import type { Host } from './host.js';
import type { MonitorSourceSink } from './monitor-script.js';
import { MONITOR_SOURCE_LINE_BYTES, MonitorSourceLines } from './monitor-source-lines.js';

const QUIET_TIMEOUT_MS = 30_000;
const MIN_RETRY_MS = 250;
const MAX_RETRY_MS = 4_000;
const MAX_RETRIES = 3;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_ID_BYTES = 4 * 1024;

class SseFailure extends Error {}
class SseResumeFailure extends SseFailure {}

interface SseCursor {
  lastEventId: string;
  retryMs: number;
  failures: number;
}

function sseLines(cursor: SseCursor, emit: (event: string, data: string) => void): MonitorSourceLines {
  let first = true;
  let event = '';
  let id = cursor.lastEventId;
  let data: string[] = [];
  let dataBytes = 0;
  return new MonitorSourceLines((rawLine) => {
    const line = first && rawLine.startsWith('\uFEFF') ? rawLine.slice(1) : rawLine;
    first = false;
    if (!line) {
      cursor.lastEventId = id;
      if (data.length > 0) emit(event || 'message', data.join('\n'));
      event = '';
      data = [];
      dataBytes = 0;
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(line[colon + 1] === ' ' ? colon + 2 : colon + 1);
    switch (field) {
      case 'event':
        if (Buffer.byteLength(value) > MONITOR_SOURCE_LINE_BYTES) {
          throw new SseFailure(`SSE event name exceeded ${MONITOR_SOURCE_LINE_BYTES} bytes`);
        }
        event = value;
        break;
      case 'data':
        dataBytes += Buffer.byteLength(value) + (data.length > 0 ? 1 : 0);
        if (dataBytes > MAX_DATA_BYTES) throw new SseFailure(`SSE event data exceeded ${MAX_DATA_BYTES} bytes`);
        data.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) {
          if (Buffer.byteLength(value) > MAX_ID_BYTES)
            throw new SseFailure(`SSE event ID exceeded ${MAX_ID_BYTES} bytes`);
          id = value;
        }
        break;
      case 'retry':
        if (/^\d+$/.test(value)) cursor.retryMs = Math.max(MIN_RETRY_MS, Math.min(MAX_RETRY_MS, Number(value)));
        break;
    }
  });
}

async function attemptSse(
  host: Pick<Host, 'fetch'>,
  url: URL,
  headers: Headers,
  cursor: SseCursor,
  sink: MonitorSourceSink,
  signal: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const attemptSignal = AbortSignal.any([signal, controller.signal]);
  const requestHeaders = new Headers(headers);
  if (cursor.lastEventId) {
    // Fetch headers accept byte strings, but SSE IDs travel as UTF-8 bytes on the wire.
    const bytes = Buffer.from(cursor.lastEventId, 'utf8');
    const id = bytes.toString('latin1');
    if (!bytes.some((byte) => (byte < 32 && byte !== 9) || byte === 127)) {
      requestHeaders.set('last-event-id', id);
    }
    // Do not silently resume at a different ID if Fetch normalized an opaque cursor.
    if (requestHeaders.get('last-event-id') !== id) {
      throw new SseResumeFailure('SSE event ID cannot be preserved in Last-Event-ID');
    }
  }
  const timeoutError = new SseFailure(`SSE stream was quiet for ${QUIET_TIMEOUT_MS / 1_000} seconds`);
  const quietTimeout = () => setTimeout(() => controller.abort(timeoutError), QUIET_TIMEOUT_MS);
  let timer = quietTimeout();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => {
    void reader?.cancel().catch(() => undefined);
  };
  try {
    const response = await host.fetch(url, { headers: requestHeaders, redirect: 'error', signal: attemptSignal });
    reader = response.body?.getReader();
    attemptSignal.addEventListener('abort', cancel, { once: true });
    attemptSignal.throwIfAborted();
    if (response.status === 204) return;
    if (response.status !== 200) throw new SseFailure(`SSE request returned HTTP ${response.status}`);
    const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mime !== 'text/event-stream' || !reader) throw new SseFailure('SSE response was not an event stream');
    const lines = sseLines(cursor, (event, data) => {
      if (attemptSignal.aborted) return;
      cursor.failures = 0;
      sink.event({ type: 'sse', event, id: cursor.lastEventId, data });
    });
    for (;;) {
      const chunk = await reader.read();
      attemptSignal.throwIfAborted();
      if (chunk.done) throw new SseFailure('SSE stream disconnected');
      if (chunk.value.length > 0) {
        clearTimeout(timer);
        timer = quietTimeout();
      }
      if (!lines.write(chunk.value)) throw new SseFailure(`SSE line exceeded ${MONITOR_SOURCE_LINE_BYTES} bytes`);
      attemptSignal.throwIfAborted();
    }
  } catch (error) {
    if (controller.signal.reason === timeoutError) throw timeoutError;
    throw error;
  } finally {
    clearTimeout(timer);
    attemptSignal.removeEventListener('abort', cancel);
    cancel();
    controller.abort();
  }
}

function waitToRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

export async function followMonitorSse(
  host: Pick<Host, 'fetch'>,
  url: URL,
  headers: Headers,
  sink: MonitorSourceSink,
  signal: AbortSignal,
  lastEventId = '',
): Promise<void> {
  headers.set('accept', 'text/event-stream');
  headers.delete('last-event-id');
  const cursor: SseCursor = { lastEventId, retryMs: MIN_RETRY_MS, failures: 0 };
  while (!signal.aborted) {
    try {
      await attemptSse(host, url, headers, cursor, sink, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SseResumeFailure) {
        sink.end(error.message);
        return;
      }
      if (++cursor.failures > MAX_RETRIES) {
        const reason = error instanceof SseFailure ? error.message : 'SSE connection failed';
        sink.end(`${reason} after ${MAX_RETRIES} reconnects`);
        return;
      }
      const retryMs = Math.min(MAX_RETRY_MS, cursor.retryMs * 2 ** (cursor.failures - 1));
      await waitToRetry(retryMs, signal);
      continue;
    }
    if (!signal.aborted) sink.end();
    return;
  }
}
