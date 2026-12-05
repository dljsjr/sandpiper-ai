import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Host } from './host.js';
import { parseMonitorHeaders, parseMonitorUrl, resolveMonitorHeaders } from './monitor-http.js';
import { execMonitorProcess, parseMonitorCommand } from './monitor-io-process.js';
import type { MonitorIOArgs, MonitorIOCall, MonitorIOName } from './monitor-script.js';

const MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_PENDING_READS = 4;
let pendingReads = 0;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export const MONITOR_IO_API = `
type MonitorHeaders = Record<string, string | { env: string; prefix?: string }>;
// POSIX only. Direct execution, no implicit shell. Returns normal exit codes, including nonzero.
declare function exec(command: string, args?: string[], options?: { timeoutMs?: number }):
  Promise<{ stdout: string; stderr: string; exitCode: number }>;
// HTTP(S) only; redirects are not followed. Body is UTF-8 text (use JSON.parse for JSON).
// Use { env: 'TOKEN', prefix: 'Bearer ' } for credentials, not literals. Use HTTPS for remote credentials.
declare function http(url: string, options?: {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
  headers?: MonitorHeaders;
  body?: string;
  timeoutMs?: number;
}): Promise<{ status: number; body: string }>;
// Reads UTF-8 from a regular file, relative to the monitor's working directory unless absolute.
// At most 4 file reads can be in progress across monitors.
declare function read(path: string): Promise<string>;
// All I/O is cancellable and capped at 256 KiB per result (stdout + stderr for exec).
// Timeout or size limit exceeded: throws. Default I/O timeout: 10,000 ms; max timeoutMs: 30,000 ms.
`.trim();

type HttpCall = Extract<MonitorIOArgs, { name: 'http' }>;

function options(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  // Optional positional arguments arrive as null when the sandbox serializes undefined.
  if (value == null) return {};
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Monitor I/O options must be an object');
  }
  const entries = Object.entries(value);
  if (entries.some(([key]) => !allowed.includes(key))) throw new TypeError('Unknown monitor I/O option');
  return Object.fromEntries(entries);
}

function timeout(value: unknown): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function boundedString(value: unknown, byteLimit: number): value is string {
  return typeof value === 'string' && value.length <= byteLimit && Buffer.byteLength(value) <= byteLimit;
}

export function parseMonitorIOArgs(name: MonitorIOName, value: unknown): MonitorIOArgs {
  if (!Array.isArray(value) || value.length < 1) throw new TypeError(`${name} takes positional arguments`);
  const [first, second, third]: readonly unknown[] = value;
  switch (name) {
    case 'exec': {
      if (value.length > 3) throw new TypeError('exec takes command, args?, and options?');
      const command = parseMonitorCommand(first, second ?? undefined);
      const config = options(third, ['timeoutMs']);
      return { name, ...command, timeoutMs: timeout(config.timeoutMs) };
    }
    case 'http': {
      if (value.length > 2) throw new TypeError('http takes url and options?');
      const config = options(second, ['method', 'headers', 'body', 'timeoutMs']);
      const method = config.method === undefined ? 'GET' : config.method;
      if (typeof method !== 'string' || !METHODS.has(method)) throw new TypeError('Unsupported HTTP method');
      const { body } = config;
      if (body !== undefined && (!boundedString(body, MAX_BYTES) || method === 'GET' || method === 'HEAD')) {
        throw new TypeError('HTTP body must be a string within the size limit, and is not allowed with GET or HEAD');
      }
      return {
        name,
        url: parseMonitorUrl(first),
        method,
        headers: parseMonitorHeaders(config.headers),
        body,
        timeoutMs: timeout(config.timeoutMs),
      };
    }
    case 'read':
      if (value.length !== 1 || !boundedString(first, 4096) || !first || first.includes('\0')) {
        throw new TypeError('read takes one nonempty path without NUL bytes and within the size limit');
      }
      return { name, path: first };
  }
}

async function fetchText(host: Pick<Host, 'env' | 'fetch'>, call: HttpCall, signal: AbortSignal) {
  const headers = resolveMonitorHeaders(call.headers, host.env);
  let response: Response;
  try {
    response = await host.fetch(call.url, {
      method: call.method,
      headers,
      body: call.body,
      redirect: 'error',
      signal,
    });
  } catch {
    signal.throwIfAborted();
    // Runtime errors can contain the requested URL or credentials. Do not keep the cause.
    throw new Error('Monitor HTTP request failed');
  }
  const reader = response.body?.getReader();
  if (!reader) return { status: response.status, body: '' };
  let size = 0;
  let body = '';
  const decoder = new TextDecoder();
  const cancel = () => {
    // A stalled peer need not acknowledge cancellation before the invocation can end.
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return { status: response.status, body: body + decoder.decode() };
      size += value.byteLength;
      if (size > MAX_BYTES) throw new RangeError('Monitor HTTP response exceeds the size limit');
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (size > MAX_BYTES) throw error;
    throw new Error('Monitor HTTP response could not be read');
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readText(path: string, signal: AbortSignal, openPath: typeof open): Promise<string> {
  // File syscalls are not abortable. Keep the slot until the handle is actually closed.
  if (pendingReads >= MAX_PENDING_READS) throw new Error('Monitor file read capacity reached');
  pendingReads++;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
    const file = await openPath(path, flags).catch(() => {
      signal.throwIfAborted();
      throw new Error('Monitor could not open the file');
    });
    try {
      signal.throwIfAborted();
      if (!(await file.stat()).isFile()) throw new TypeError('Monitor read requires a regular file');
      signal.throwIfAborted();
      const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        signal.throwIfAborted();
        if (!bytesRead) return buffer.toString('utf8', 0, size);
        size += bytesRead;
      }
      throw new RangeError('Monitor file exceeds the size limit');
    } finally {
      await file.close();
    }
  } finally {
    pendingReads--;
  }
}

async function withinIODeadline<T>(parent: AbortSignal, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>) {
  if (parent.aborted) throw new Error('Monitor I/O cancelled');
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Monitor I/O cancelled'));
  const timer = setTimeout(
    () => controller.abort(new DOMException('Monitor I/O timed out', 'TimeoutError')),
    timeoutMs,
  );
  parent.addEventListener('abort', abort, { once: true });
  const { signal } = controller;
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([cancelled.promise, run(signal)]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    parent.removeEventListener('abort', abort);
  }
}

export function createMonitorIO(host: Host, cwd: string, openPath = open): MonitorIOCall {
  return async (call, signal) => {
    switch (call.name) {
      case 'exec':
        return withinIODeadline(signal, call.timeoutMs, (ioSignal) =>
          execMonitorProcess(host, cwd, call.command, call.args, MAX_BYTES, ioSignal),
        );
      case 'http':
        return withinIODeadline(signal, call.timeoutMs, (ioSignal) => fetchText(host, call, ioSignal));
      case 'read':
        return withinIODeadline(signal, DEFAULT_TIMEOUT_MS, (ioSignal) =>
          readText(resolve(cwd, call.path), ioSignal, openPath),
        );
    }
  };
}
