import { type BigIntStats, statSync, watch } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { Host } from './host.js';
import { parseMonitorHeaders, parseMonitorUrl, resolveMonitorHeaders } from './monitor-http.js';
import { parseMonitorCommand, spawnMonitorProcess, stopMonitorProcess } from './monitor-io-process.js';
import type { MonitorSourceSink, OpenMonitorSource } from './monitor-script.js';
import { MONITOR_SOURCE_LINE_BYTES, MonitorSourceLines } from './monitor-source-lines.js';
import { followMonitorSse } from './monitor-sse.js';
import { isRecord } from './utils.js';

const MAX_PATH_BYTES = 4_096;
const FILE_WATCH_STARTUP_CHECK_MS = 250;

function sourcePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > MAX_PATH_BYTES ||
    value.includes('\0') ||
    Buffer.byteLength(value) > MAX_PATH_BYTES
  ) {
    throw new Error(`Monitor file path must be nonempty, contain no NUL, and use at most ${MAX_PATH_BYTES} bytes`);
  }
  return value;
}

function sourceFields(source: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(source).some((key) => key !== 'type' && !fields.includes(key))) {
    throw new Error('Unexpected monitor source field');
  }
}

function sourceError(label: string, error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^E[A-Z0-9_]{1,31}$/.test(code) ? `${label} (${code})` : label;
}

function openProcess(
  host: Host,
  cwd: string,
  command: string,
  args: readonly string[],
  sink: MonitorSourceSink,
  signal: AbortSignal,
): () => string | undefined {
  const child = spawnMonitorProcess(host, cwd, command, args);
  let stopped = false;
  let stopError: string | undefined;
  const removeExitHook = host.onExit(() => {
    if (stopped && stopError) cleanup();
    else stop();
  });
  signal.addEventListener('abort', stop, { once: true });

  function cleanup(): string | undefined {
    try {
      stopMonitorProcess(child);
      removeExitHook();
    } catch (error) {
      return sourceError('Could not stop process', error);
    }
  }

  function stop(): string | undefined {
    if (!stopped) {
      stopped = true;
      signal.removeEventListener('abort', stop);
      stopError = cleanup();
    }
    return stopError;
  }

  function end(error?: string): void {
    if (stopped) return;
    const stopError = stop();
    sink.end(error ?? stopError);
  }

  const output = (['stdout', 'stderr'] as const).map((stream) => {
    const lines = new MonitorSourceLines((line) => {
      if (!stopped) sink.event({ type: 'process', stream, line });
    });
    child.onOutput(stream, (chunk) => {
      if (!stopped && !lines.write(chunk)) end(`Process ${stream} line exceeded ${MONITOR_SOURCE_LINE_BYTES} bytes`);
    });
    return lines;
  });
  child.onExit(() => {
    if (stopped) return;
    try {
      // A descendant can hold the output pipes open after the leader exits.
      child.kill('SIGKILL');
    } catch (error) {
      end(sourceError('Could not stop process group', error));
    }
  });
  child.onError((error) => end(sourceError('Process failed', error)));
  child.onClose((code, exitSignal) => {
    if (stopped) return;
    for (const lines of output) lines.finish();
    end(code === 0 ? undefined : `Process ended with ${exitSignal ?? `exit code ${code}`}`);
  });
  return stop;
}

function openFile(path: string, sink: MonitorSourceSink, signal: AbortSignal): void {
  const { initial, watcher } = (() => {
    try {
      const initial = statSync(path, { bigint: true });
      if (!initial.isFile()) throw new Error('Not a regular file');
      // Watch the directory entry so replacing a file doesn't leave us watching its old inode.
      return { initial, watcher: watch(dirname(path), { persistent: false }) };
    } catch (error) {
      throw new Error(sourceError('Could not watch file', error));
    }
  })();
  let previous: BigIntStats | undefined = initial;
  const name = basename(path);
  let stopped = false;
  // A write right after `watch()` can precede the OS subscription becoming ready.
  const startupCheck = setTimeout(scan, FILE_WATCH_STARTUP_CHECK_MS).unref();
  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearTimeout(startupCheck);
    signal.removeEventListener('abort', stop);
    watcher.close();
  }
  signal.addEventListener('abort', stop, { once: true });
  function fail(error: unknown): void {
    if (stopped) return;
    stop();
    sink.end(sourceError('File watch failed', error));
  }
  function scan(): void {
    if (stopped) return;
    let current: BigIntStats | undefined;
    try {
      current = statSync(path, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
      fail(error);
      return;
    }
    // A watch event may have no filename, or the platform may report rename for a write.
    const moved = previous?.ino !== current?.ino || previous?.dev !== current?.dev;
    const changed =
      previous?.mtimeNs !== current?.mtimeNs ||
      previous?.ctimeNs !== current?.ctimeNs ||
      previous?.size !== current?.size;
    previous = current;
    if (moved || changed) sink.event({ type: 'file', event: moved ? 'rename' : 'change', path });
  }
  watcher.on('change', (_event, filename) => {
    if (filename === name || filename === null) scan();
  });
  watcher.on('error', fail);
  watcher.on('close', () => fail(undefined));
}

export function createMonitorSourceOpener(host: Host, cwd: string): OpenMonitorSource {
  return (source, sink, signal) => {
    if (signal.aborted) return;
    if (!isRecord(source)) throw new Error('Monitor source must be an object');
    switch (source.type) {
      case 'process': {
        sourceFields(source, ['command', 'args']);
        const { command, args } = parseMonitorCommand(source.command, source.args);
        return openProcess(host, cwd, command, args, sink, signal);
      }
      case 'file':
        sourceFields(source, ['path']);
        openFile(resolve(cwd, sourcePath(source.path)), sink, signal);
        return;
      case 'sse': {
        sourceFields(source, ['url', 'headers']);
        const url = parseMonitorUrl(source.url);
        const headers = resolveMonitorHeaders(parseMonitorHeaders(source.headers), host.env);
        void followMonitorSse(host, url, headers, sink, signal);
        return;
      }
      default:
        throw new Error('Monitor source type must be process, file, or sse');
    }
  };
}
