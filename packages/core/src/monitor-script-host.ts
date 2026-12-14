import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync, unwatchFile, watchFile } from 'node:fs';
import { resolve } from 'node:path';
import type { Host, SpawnedProcess } from './host.js';
import { monitorTempPath, SpillQueue } from './monitor-feed.js';
import { parseMonitorHeaders, parseMonitorUrl, resolveMonitorHeaders } from './monitor-http.js';
import { createMonitorIO, parseMonitorIOArgs } from './monitor-io.js';
import { parseMonitorCommand, spawnMonitorProcess, stopMonitorProcess } from './monitor-io-process.js';
import { MonitorPacer, type PacedCall } from './monitor-pacing.js';
import { parseMonitorDuration } from './monitor-plan.js';
import type {
  MonitorCallResult,
  MonitorRuntime,
  MonitorScriptOutcome,
  MonitorVm,
  MonitorVmListener,
} from './monitor-runtime.js';
import { MonitorSourceLines } from './monitor-source-lines.js';
import { followMonitorSse } from './monitor-sse.js';
import { errorMessage, isRecord } from './utils.js';

export const MAX_LIVE_PROCESSES = 8;
const EXEC_TAIL_BYTES = 256 * 1024;
const MAX_WAIT_MS = 30 * 86_400_000;
const MIN_POLL_MS = 1_000;
const FOLLOW_INTERVAL_MS = 250;
const FOLLOW_READ_BYTES = 1024 * 1024;
const MAX_OPEN_HANDLES = 64;
const MAX_PENDING_CALLS = 256;
/** After the leader exits, a descendant outside its group can hold the pipes; stop waiting after this. */
const PIPE_GRACE_MS = 250;
const MAX_CAPTURED_ITEMS_BYTES = 4 * 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;

export type ScriptStatus = 'running' | 'completed' | 'failed' | 'expired' | 'stopped';
export type ScriptNoticeKind = 'notify' | 'completed' | 'failed' | 'expired' | 'stopped';

export interface ScriptNotice {
  readonly id: string;
  readonly kind: ScriptNoticeKind;
  readonly summary: string;
  readonly data?: unknown;
  readonly atMs: number;
}

export interface ScriptMonitorSpec {
  readonly id: string;
  readonly code: string;
  readonly cwd: string;
  readonly registeredAtMs: number;
  readonly expiresAtMs: number | null;
}

export interface ScriptHostServices {
  readonly runtime: MonitorRuntime;
  readonly host: Host;
  now(): number;
  notice(notice: ScriptNotice): void;
  /** `console.log()` output, recorded without waking the agent. */
  log(id: string, text: string): void;
  changed(): void;
  ended(monitor: ScriptMonitor): void;
}

export interface ScriptListing {
  readonly id: string;
  readonly type: 'script';
  readonly status: ScriptStatus;
  readonly registeredAtMs: number;
  readonly expiresAtMs: number | null;
  readonly lastNotice: ScriptNotice | null;
  readonly failuresInRow: number;
  readonly lastFailure?: string;
  readonly throttledMs: number;
  readonly liveProcesses: number;
}

export interface PendingCallRecord {
  readonly callId: number;
  readonly name: string;
  readonly args: readonly unknown[];
  readonly deadlineAt?: number;
  /** A result the host had but had not delivered when the snapshot was taken. */
  readonly result?: MonitorCallResult;
}

interface HandleRecordBase {
  readonly id: number;
  /** Items the host had received but the script had not read yet. */
  readonly items?: readonly unknown[];
}

export type HandleRecord =
  | (HandleRecordBase & { readonly kind: 'process'; readonly exit?: ProcessExit })
  | (HandleRecordBase & { readonly kind: 'follow'; readonly path: string; readonly offset: number })
  | (HandleRecordBase & {
      readonly kind: 'stream';
      readonly url: string;
      readonly headers: unknown;
      readonly lastEventId: string;
    });

/** Everything needed to resume a script where it stopped. */
export interface ScriptResumeState {
  readonly snapshot: Uint8Array;
  readonly calls: readonly PendingCallRecord[];
  readonly handles: readonly HandleRecord[];
}

interface PendingCall {
  readonly callId: number;
  readonly name: string;
  readonly args: readonly unknown[];
  readonly controller: AbortController;
  deadlineAt?: number;
}

interface Feed {
  readonly id: number;
  readonly queue: SpillQueue<unknown>;
  ended: boolean;
  error?: string;
  waiter?: { resolve(batch: { items: unknown[]; ended: boolean }): void; reject(error: Error): void };
}

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly interrupted?: true;
}

interface ProcessHandle extends Feed {
  readonly kind: 'process';
  following: boolean;
  child?: SpawnedProcess;
  exit?: ProcessExit;
  readonly exited: PromiseWithResolvers<ProcessExit>;
}

interface FollowHandle extends Feed {
  readonly kind: 'follow';
  readonly path: string;
  offset: number;
  /** Where the last complete line ends; a resumed follow starts here so no line is cut. */
  completeOffset(): number;
  close(): void;
}

interface StreamHandle extends Feed {
  readonly kind: 'stream';
  readonly url: string;
  readonly headers: unknown;
  lastEventId: string;
  readonly controller: AbortController;
}

type Handle = ProcessHandle | FollowHandle | StreamHandle;

function drainItems(handle: Handle): readonly unknown[] | undefined {
  const items: unknown[] = [];
  let bytes = 0;
  while (!handle.queue.empty && bytes < MAX_CAPTURED_ITEMS_BYTES) {
    for (const item of handle.queue.take()) {
      items.push(item);
      bytes += Buffer.byteLength(JSON.stringify(item));
    }
  }
  return items.length > 0 ? items : undefined;
}

function handleRecord(handle: Handle): HandleRecord {
  const items = drainItems(handle);
  const base = { id: handle.id, ...(items ? { items } : {}) };
  if (handle.kind === 'process') return { ...base, kind: 'process', ...(handle.exit ? { exit: handle.exit } : {}) };
  if (handle.kind === 'follow') return { ...base, kind: 'follow', path: handle.path, offset: handle.completeOffset() };
  return { ...base, kind: 'stream', url: handle.url, headers: handle.headers, lastEventId: handle.lastEventId };
}

/** Resolves once a process is over: when its pipes close, or shortly after it exits if a descendant holds them. */
function processEnd(child: SpawnedProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolveEnd, reject) => {
    let settled = false;
    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      resolveEnd({ code, signal });
    };
    child.onError(() => {
      if (settled) return;
      settled = true;
      reject(new Error('The command could not start'));
    });
    child.onClose((code, signal) => finish(code, signal));
    child.onExit((code, signal) => {
      // A descendant can hold the output pipes open after the leader exits.
      try {
        child.kill('SIGKILL');
      } catch {}
      setTimeout(() => {
        if (settled) return;
        child.closeStdio();
        finish(code, signal);
      }, PIPE_GRACE_MS).unref();
    });
  });
}

class InterruptedError extends Error {
  override readonly name = 'Interrupted';
}

function callError(error: unknown): MonitorCallResult {
  const name = error instanceof Error && error.name !== 'Error' ? error.name : undefined;
  return { ok: false, error: { ...(name ? { name } : {}), message: errorMessage(error).slice(0, 1024) } };
}

function options(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (value == null) return {};
  if (!isRecord(value)) throw new TypeError(`${label} options must be an object`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new TypeError(`Unknown ${label} option: ${unknown}`);
  return value;
}

/** Collects one output stream, keeping its tail in memory and the whole stream in a file once it is large. */
class StreamCapture {
  private parts: Buffer[] = [];
  private bytes = 0;
  private file: string | undefined;

  constructor(
    private readonly tmpDir: string,
    private readonly monitorId: string,
    private readonly label: string,
  ) {}

  append(chunk: Buffer): void {
    if (this.file === undefined && this.bytes + chunk.length > EXEC_TAIL_BYTES) {
      this.file = monitorTempPath(this.tmpDir, this.monitorId, this.label, '.log');
      for (const part of this.parts) appendFileSync(this.file, part);
    }
    if (this.file !== undefined) appendFileSync(this.file, chunk);
    this.parts.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > EXEC_TAIL_BYTES && this.parts.length > 1) this.bytes -= (this.parts.shift() as Buffer).length;
  }

  text(): string {
    const tail = Buffer.concat(this.parts);
    return tail.subarray(Math.max(0, tail.length - EXEC_TAIL_BYTES)).toString('utf8');
  }

  get outputFile(): string | undefined {
    return this.file;
  }
}

/** The host side of one scripted monitor: its VM, the work it starts, and how it ends. */
export class ScriptMonitor {
  private vm: MonitorVm | undefined;
  private readonly calls = new Map<number, PendingCall>();
  private readonly handles = new Map<number, Handle>();
  private readonly pacer: MonitorPacer;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private liveProcesses = 0;
  private lastNotice: ScriptNotice | null = null;
  private failuresInRow = 0;
  private lastFailure: string | undefined;
  private throttledMs = 0;
  private ending = false;
  /** While a snapshot is taken, results wait here so the snapshot and the call list agree. */
  private held: Map<number, MonitorCallResult> | undefined;
  status: ScriptStatus = 'running';

  private constructor(
    readonly spec: ScriptMonitorSpec,
    private readonly services: ScriptHostServices,
  ) {
    this.pacer = new MonitorPacer(() => Date.now());
  }

  /** Load the module and start the default export. Rejects when the module cannot load. */
  static async start(spec: ScriptMonitorSpec, services: ScriptHostServices): Promise<ScriptMonitor> {
    const monitor = new ScriptMonitor(spec, services);
    monitor.vm = await services.runtime.create(spec.code, monitor.listener());
    monitor.vm.start(`${spec.id} completed`);
    monitor.armExpiry();
    return monitor;
  }

  /** Restore a snapshot and continue the script, replaying or rejecting the calls it was waiting on. */
  static async resume(
    spec: ScriptMonitorSpec,
    services: ScriptHostServices,
    state: ScriptResumeState,
  ): Promise<ScriptMonitor> {
    const monitor = new ScriptMonitor(spec, services);
    monitor.vm = await services.runtime.restore(state.snapshot, monitor.listener());
    for (const record of state.handles) {
      try {
        monitor.restoreHandle(record);
      } catch (error) {
        monitor.failedHandle(record.id, errorMessage(error));
      }
    }
    for (const call of state.calls) monitor.replay(call);
    monitor.armExpiry();
    return monitor;
  }

  listing(): ScriptListing {
    return {
      id: this.spec.id,
      type: 'script',
      status: this.status,
      registeredAtMs: this.spec.registeredAtMs,
      expiresAtMs: this.spec.expiresAtMs,
      lastNotice: this.lastNotice,
      failuresInRow: this.failuresInRow,
      ...(this.lastFailure === undefined ? {} : { lastFailure: this.lastFailure }),
      throttledMs: this.throttledMs,
      liveProcesses: this.liveProcesses,
    };
  }

  /**
   * Stop the monitor from outside: run `onStop`, then stop everything it started. A stop the agent
   * asked for is not announced back to it; the tool result already says so.
   */
  async stop(reason: 'stopped' | 'expired'): Promise<void> {
    if (this.ending) return;
    const hookError = await this.vm?.stop(reason === 'expired' ? 'expired' : 'stop_monitor');
    const summary = reason === 'expired' ? `${this.spec.id} expired` : `${this.spec.id} stopped`;
    this.end(
      reason,
      hookError ? `${summary}; ${hookError}` : summary,
      undefined,
      reason === 'expired' || hookError !== undefined,
    );
  }

  /** End without hooks or notices, for session shutdown and branch changes. */
  withdraw(): void {
    if (this.ending) return;
    this.ending = true;
    this.cleanup();
    this.services.ended(this);
  }

  /**
   * Capture the script while it waits on host calls, for resumption elsewhere. From here on, results
   * are held back from this VM, so callers withdraw the monitor afterwards.
   */
  async capture(): Promise<ScriptResumeState> {
    if (!this.vm || this.ending) throw new Error('The monitor is not running');
    const held = new Map<number, MonitorCallResult>();
    this.held = held;
    const snapshot = await this.vm.snapshot();
    return {
      snapshot,
      calls: [...this.calls.values()].map(({ callId, name, args, deadlineAt }) => {
        const result = held.get(callId);
        return {
          callId,
          name,
          args,
          ...(deadlineAt === undefined ? {} : { deadlineAt }),
          ...(result === undefined ? {} : { result }),
        };
      }),
      handles: [...this.handles.values()].map(handleRecord),
    };
  }

  private listener(): MonitorVmListener {
    return {
      call: (callId, name, args) =>
        this.call({ callId, name, args, controller: new AbortController() }, this.perform(callId, name, args)),
      send: (name, args) => this.receive(name, args),
      outcome: (outcome: MonitorScriptOutcome) => this.end(outcome.kind, outcome.summary, outcome.data),
      throttled: (pausedMs) => {
        this.throttledMs = pausedMs;
        this.services.changed();
      },
    };
  }

  private call(call: PendingCall, work: (call: PendingCall) => Promise<unknown>): void {
    if (this.calls.size >= MAX_PENDING_CALLS) {
      this.vm?.settle(
        call.callId,
        callError(new RangeError(`A monitor can wait on at most ${MAX_PENDING_CALLS} calls at once`)),
      );
      return;
    }
    this.calls.set(call.callId, call);
    void work(call).then(
      (value) => this.settle(call, { ok: true, value }),
      (error: unknown) => this.settle(call, callError(error)),
    );
  }

  private settle(call: PendingCall, result: MonitorCallResult): void {
    if (this.ending || this.calls.get(call.callId) !== call) return;
    if (this.held) {
      this.held.set(call.callId, result);
      return;
    }
    this.calls.delete(call.callId);
    this.vm?.settle(call.callId, result);
  }

  private perform(callId: number, name: string, args: readonly unknown[]): (call: PendingCall) => Promise<unknown> {
    return async (call) => {
      switch (name) {
        case 'sleep':
          return this.wait(call, parseMonitorDuration(args[0], 'sleep duration'));
        case 'pollWait': {
          const ms = parseMonitorDuration(args[0], 'poll interval');
          if (ms < MIN_POLL_MS) throw new RangeError('poll interval must be at least 1s');
          return this.wait(call, ms);
        }
        case 'exec':
          return this.paced('exec', call, () => this.exec(args, call.controller.signal));
        case 'http':
        case 'read': {
          const parsed = parseMonitorIOArgs(name, args);
          return this.paced(name, call, () => this.io(parsed, call.controller.signal));
        }
        case 'next':
          return this.next(this.handle(args[0]), call);
        case 'exit':
          return this.exitOf(this.handle(args[0]));
        default:
          throw new TypeError(`Unknown monitor call ${callId}: ${name}`);
      }
    };
  }

  private io = (parsed: ReturnType<typeof parseMonitorIOArgs>, signal: AbortSignal) =>
    createMonitorIO(this.services.host, this.spec.cwd)(parsed, signal);

  private wait(call: PendingCall, ms: number): Promise<undefined> {
    if (ms > MAX_WAIT_MS) throw new RangeError('Waits are limited to 30 days');
    call.deadlineAt ??= this.services.now() + ms;
    return this.delay(Math.max(0, call.deadlineAt - this.services.now()), call.controller.signal);
  }

  private delay(ms: number, signal: AbortSignal): Promise<undefined> {
    const until = Date.now() + ms;
    return new Promise((resolveDelay, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      // Node and Bun cannot schedule a single delay beyond the signed 32-bit range, so wait in parts.
      const arm = () => {
        const left = until - Date.now();
        timer = setTimeout(
          () => (left > MAX_TIMER_MS ? arm() : resolveDelay(undefined)),
          Math.min(Math.max(0, left), MAX_TIMER_MS),
        );
      };
      arm();
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new InterruptedError('The call was cancelled'));
        },
        { once: true },
      );
    });
  }

  private async paced<T>(kind: PacedCall, call: PendingCall, work: () => Promise<T>): Promise<T> {
    const delayMs = this.pacer.delayMs();
    if (delayMs > 0) await this.delay(delayMs, call.controller.signal);
    this.pacer.record(kind);
    return work();
  }

  private async exec(args: readonly unknown[], signal: AbortSignal) {
    const { command, args: commandArgs } = parseMonitorCommand(args[0], args[1] ?? undefined);
    const config = options(args[2], ['timeoutMs', 'cwd'], 'exec');
    const cwd = this.cwdOption(config.cwd);
    const timeoutMs = config.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    ) {
      throw new TypeError('exec timeoutMs must be a positive integer');
    }
    const { tmpDir } = this.services.host;
    const stdout = new StreamCapture(tmpDir, this.spec.id, 'exec-stdout');
    const stderr = new StreamCapture(tmpDir, this.spec.id, 'exec-stderr');
    const child = this.startProcess(cwd, command, commandArgs);
    child.onOutput('stdout', (chunk) => stdout.append(chunk));
    child.onOutput('stderr', (chunk) => stderr.append(chunk));
    let stoppedBy: 'timeout' | 'abort' | undefined;
    // Stopping disposes the child, so its close event may never come.
    const forced = Promise.withResolvers<{ code: null; signal: 'SIGKILL' }>();
    const stop = (reason: 'timeout' | 'abort') => {
      stoppedBy ??= reason;
      try {
        stopMonitorProcess(child);
      } catch {}
      forced.resolve({ code: null, signal: 'SIGKILL' });
    };
    const timer = typeof timeoutMs === 'number' ? setTimeout(() => stop('timeout'), timeoutMs) : undefined;
    const abort = () => stop('abort');
    signal.addEventListener('abort', abort, { once: true });
    try {
      const { code, signal: exitSignal } = await Promise.race([processEnd(child), forced.promise]);
      signal.throwIfAborted();
      const truncated = stdout.outputFile !== undefined || stderr.outputFile !== undefined;
      return {
        stdout: stdout.text(),
        stderr: stderr.text(),
        exitCode: code,
        ...(exitSignal ? { signal: exitSignal } : {}),
        ...(stoppedBy === 'timeout' ? { timedOut: true } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(stdout.outputFile ? { stdoutFile: stdout.outputFile } : {}),
        ...(stderr.outputFile ? { stderrFile: stderr.outputFile } : {}),
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.liveProcesses--;
      if (stoppedBy === undefined) child.dispose();
    }
  }

  private cwdOption(value: unknown): string {
    if (value === undefined) return this.spec.cwd;
    if (typeof value !== 'string' || !value) throw new TypeError('cwd must be a nonempty path');
    return resolve(this.spec.cwd, value);
  }

  private startProcess(cwd: string, command: string, args: readonly string[]): SpawnedProcess {
    if (this.liveProcesses >= MAX_LIVE_PROCESSES) {
      throw new RangeError(`A monitor can run at most ${MAX_LIVE_PROCESSES} processes at once`);
    }
    const child = spawnMonitorProcess(this.services.host, cwd, command, args);
    this.liveProcesses++;
    return child;
  }

  private receive(name: string, args: readonly unknown[]): void {
    if (this.ending) return;
    try {
      switch (name) {
        case 'notify':
          this.emit('notify', String(args[0]), args[1] ?? undefined);
          return;
        case 'log':
          this.services.log(this.spec.id, String(args[0]));
          return;
        case 'pollFailure':
          this.failuresInRow = Number(args[0]) || 0;
          this.lastFailure = this.failuresInRow > 0 ? String(args[1]) : undefined;
          this.services.changed();
          return;
        case 'spawn':
          void this.spawn(Number(args[0]), args[1], args[2], args[3]);
          return;
        case 'kill': {
          const handle = this.handles.get(Number(args[0]));
          const signal = String(args[1] ?? 'SIGTERM');
          if (!/^SIG[A-Z0-9]+$/.test(signal)) {
            this.services.log(this.spec.id, `kill ignored an invalid signal: ${signal}`);
            return;
          }
          if (handle?.kind === 'process' && !handle.exit) handle.child?.kill(signal as NodeJS.Signals);
          return;
        }
        case 'unfollow':
          this.unfollow(Number(args[0]));
          return;
        case 'follow':
          this.openFollow(Number(args[0]), args[1], undefined);
          return;
        case 'stream':
          this.openStream(Number(args[0]), args[1], options(args[2], ['headers'], 'stream').headers, '');
          return;
      }
    } catch (error) {
      const id = Number(args[0]);
      const handle = this.handles.get(id);
      if (handle) this.endFeed(handle, errorMessage(error));
      else if (name === 'follow' || name === 'stream') this.failedHandle(id, errorMessage(error));
      else this.services.log(this.spec.id, `${name} failed: ${errorMessage(error)}`);
    }
  }

  private feed<T extends Handle>(handle: Omit<T, 'queue' | 'ended'>): T {
    const open = [...this.handles.values()].filter(({ ended }) => !ended).length;
    if (open >= MAX_OPEN_HANDLES) {
      throw new RangeError(`A monitor can have at most ${MAX_OPEN_HANDLES} open processes, follows, and streams`);
    }
    const queue = new SpillQueue<unknown>(this.services.host.tmpDir, this.spec.id, handle.kind);
    const created = { ...handle, queue, ended: false } as T;
    this.handles.set(created.id, created);
    return created;
  }

  /** A handle that could not open or resume: reading it reports why. */
  private failedHandle(id: number, error: string): void {
    const queue = new SpillQueue<unknown>(this.services.host.tmpDir, this.spec.id, 'failed');
    this.handles.set(id, {
      kind: 'follow',
      id,
      path: '',
      offset: 0,
      completeOffset: () => 0,
      close: () => {},
      queue,
      ended: true,
      error,
    });
  }

  private async spawn(id: number, command: unknown, args: unknown, config: unknown): Promise<void> {
    let handle: ProcessHandle;
    try {
      handle = this.feed<ProcessHandle>({ kind: 'process', id, following: true, exited: Promise.withResolvers() });
    } catch (error) {
      handle = {
        kind: 'process',
        id,
        following: false,
        exited: Promise.withResolvers(),
        queue: new SpillQueue(this.services.host.tmpDir, this.spec.id, 'failed'),
        ended: false,
      };
      this.handles.set(id, handle);
      this.finishProcess(handle, { code: null, signal: null }, errorMessage(error));
      return;
    }
    try {
      const parsed = parseMonitorCommand(command, args ?? undefined);
      const cwd = this.cwdOption(options(config, ['cwd'], 'spawn').cwd);
      const delayMs = this.pacer.delayMs();
      if (delayMs > 0) await new Promise((wake) => setTimeout(wake, delayMs));
      if (this.ending) return;
      this.pacer.record('spawn');
      const child = this.startProcess(cwd, parsed.command, parsed.args);
      handle.child = child;
      const lines = (['stdout', 'stderr'] as const).map((stream) => {
        const splitter = new MonitorSourceLines((line) => this.push(handle, line));
        child.onOutput(stream, (chunk) => splitter.write(chunk, true));
        return splitter;
      });
      processEnd(child).then(
        (exit) => {
          for (const splitter of lines) splitter.finish();
          this.finishProcess(handle, exit);
        },
        (error: unknown) => this.finishProcess(handle, { code: null, signal: null }, errorMessage(error)),
      );
    } catch (error) {
      this.finishProcess(handle, { code: null, signal: null }, errorMessage(error));
    }
  }

  private finishProcess(handle: ProcessHandle, exit: ProcessExit, error?: string): void {
    if (handle.exit) return;
    handle.exit = exit;
    if (handle.child) {
      this.liveProcesses--;
      handle.child.dispose();
    }
    if (error) handle.exited.reject(new Error(error));
    else handle.exited.resolve(exit);
    // A rejection here is reported through `exit`; nothing else awaits this promise.
    handle.exited.promise.catch(() => undefined);
    this.endFeed(handle, error);
    this.services.changed();
  }

  private openFollow(id: number, path: unknown, offset: number | undefined, unread: readonly unknown[] = []): void {
    if (typeof path !== 'string' || !path) throw new TypeError('follow needs a path');
    const absolute = resolve(this.spec.cwd, path);
    let ino = existsSync(absolute) ? statSync(absolute).ino : 0;
    const splitter = new MonitorSourceLines((line) => this.push(handle, line));
    const handle: FollowHandle = this.feed<FollowHandle>({
      kind: 'follow',
      id,
      path,
      offset: offset ?? (existsSync(absolute) ? statSync(absolute).size : 0),
      completeOffset: (): number => handle.offset - splitter.pendingBytes,
      close: () => unwatchFile(absolute, listener),
    });
    // Lines the script had not read before a restart come before anything read now.
    for (const item of unread) handle.queue.push(item);
    const read = (size: number) => {
      const fd = openSync(absolute, 'r');
      try {
        const buffer = Buffer.allocUnsafe(Math.min(FOLLOW_READ_BYTES, size - handle.offset));
        while (handle.offset < size) {
          const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, size - handle.offset), handle.offset);
          if (bytes === 0) break;
          handle.offset += bytes;
          splitter.write(buffer.subarray(0, bytes), true);
        }
      } finally {
        closeSync(fd);
      }
    };
    const listener = (current: { ino: number; size: number }) => {
      try {
        if (current.ino !== ino) {
          ino = current.ino;
          handle.offset = 0;
        }
        if (current.size < handle.offset) handle.offset = 0;
        if (current.size > handle.offset) read(current.size);
      } catch (error) {
        // An error here would otherwise escape into Pi as an uncaught exception.
        handle.close();
        this.endFeed(handle, `follow ${path} failed: ${errorMessage(error)}`);
      }
    };
    watchFile(absolute, { interval: FOLLOW_INTERVAL_MS, persistent: false }, listener);
    if (offset !== undefined && existsSync(absolute)) listener(statSync(absolute));
  }

  private openStream(
    id: number,
    url: unknown,
    headers: unknown,
    lastEventId: string,
    unread: readonly unknown[] = [],
  ): void {
    const controller = new AbortController();
    const handle = this.feed<StreamHandle>({
      kind: 'stream',
      id,
      url: String(url),
      headers: headers ?? {},
      lastEventId,
      controller,
    });
    for (const item of unread) handle.queue.push(item);
    const parsedUrl = parseMonitorUrl(url);
    const resolved = resolveMonitorHeaders(parseMonitorHeaders(headers ?? {}), this.services.host.env);
    void followMonitorSse(
      this.services.host,
      parsedUrl,
      resolved,
      {
        event: (event) => {
          if (event.type !== 'sse') return;
          handle.lastEventId = event.id;
          this.push(handle, { event: event.event, id: event.id, data: event.data });
        },
        end: (error) => this.endFeed(handle, error),
      },
      controller.signal,
      lastEventId,
    );
  }

  private restoreHandle(record: HandleRecord): void {
    switch (record.kind) {
      case 'process': {
        const handle = this.feed<ProcessHandle>({
          kind: 'process',
          id: record.id,
          following: true,
          exited: Promise.withResolvers(),
        });
        for (const item of record.items ?? []) handle.queue.push(item);
        this.finishProcess(handle, record.exit ?? { code: null, signal: 'SIGKILL', interrupted: true });
        return;
      }
      case 'follow':
        this.openFollow(record.id, record.path, record.offset, record.items);
        return;
      case 'stream':
        this.openStream(record.id, record.url, record.headers, record.lastEventId, record.items);
        return;
    }
  }

  private replay(record: PendingCallRecord): void {
    const call: PendingCall = { ...record, controller: new AbortController() };
    if (record.result) {
      const { result } = record;
      this.call(call, async () => {
        if (!result.ok)
          throw Object.assign(new Error(result.error.message), result.error.name ? { name: result.error.name } : {});
        return result.value;
      });
      return;
    }
    const interrupted = (what: string) => async () => {
      throw new InterruptedError(`${what} was interrupted when the session restarted`);
    };
    const method =
      isRecord(record.args[1]) && typeof record.args[1].method === 'string' ? record.args[1].method : 'GET';
    const work =
      record.name === 'exec'
        ? interrupted('exec')
        : record.name === 'http' && method !== 'GET' && method !== 'HEAD'
          ? interrupted(`An HTTP ${method}`)
          : this.perform(record.callId, record.name, record.args);
    this.call(call, work);
  }

  private handle(id: unknown): Handle {
    const handle = this.handles.get(Number(id));
    if (!handle) throw new Error('Unknown process or stream handle');
    return handle;
  }

  private next(handle: Handle, call: PendingCall): Promise<{ items: unknown[]; ended: boolean }> {
    if (handle.kind === 'process' && !handle.following) handle.following = !handle.ended;
    if (!handle.queue.empty) return Promise.resolve({ items: handle.queue.take(), ended: false });
    if (handle.ended) {
      if (handle.error && handle.kind !== 'process') return Promise.reject(new Error(handle.error));
      return Promise.resolve({ items: [], ended: true });
    }
    return new Promise((resolveBatch, reject) => {
      handle.waiter = { resolve: resolveBatch, reject };
      call.controller.signal.addEventListener('abort', () => reject(new InterruptedError('The call was cancelled')), {
        once: true,
      });
    });
  }

  private exitOf(handle: Handle): Promise<ProcessExit> {
    if (handle.kind !== 'process') throw new TypeError('Only spawned processes have an exit');
    return handle.exited.promise;
  }

  private push(handle: Handle, item: unknown): void {
    if (this.ending || (handle.kind === 'process' && !handle.following)) return;
    handle.queue.push(item);
    const waiter = handle.waiter;
    if (!waiter) return;
    handle.waiter = undefined;
    waiter.resolve({ items: handle.queue.take(), ended: false });
  }

  private endFeed(handle: Handle, error?: string): void {
    if (handle.ended) return;
    handle.ended = true;
    if (error) handle.error = error;
    const waiter = handle.waiter;
    if (!waiter) return;
    handle.waiter = undefined;
    if (error && handle.queue.empty && handle.kind !== 'process') waiter.reject(new Error(error));
    else waiter.resolve({ items: handle.queue.take(), ended: handle.queue.empty });
  }

  private unfollow(id: number): void {
    const handle = this.handles.get(id);
    if (!handle) return;
    if (handle.kind === 'process') {
      handle.following = false;
      handle.queue.clear();
      return;
    }
    this.closeFeed(handle);
    this.handles.delete(id);
  }

  private closeFeed(handle: Handle): void {
    if (handle.kind === 'follow') handle.close();
    if (handle.kind === 'stream') handle.controller.abort();
    if (handle.kind === 'process' && handle.child && !handle.exit) {
      try {
        stopMonitorProcess(handle.child);
      } catch {}
      handle.exit = { code: null, signal: 'SIGKILL' };
      this.liveProcesses--;
    }
    handle.queue.clear();
  }

  private emit(kind: ScriptNoticeKind, summary: string, data?: unknown): void {
    const notice: ScriptNotice = {
      id: this.spec.id,
      kind,
      summary,
      ...(data === undefined || data === null ? {} : { data }),
      atMs: this.services.now(),
    };
    this.lastNotice = notice;
    this.services.notice(notice);
    this.services.changed();
  }

  private armExpiry(): void {
    const { expiresAtMs } = this.spec;
    if (expiresAtMs === null || this.ending) return;
    const delay = Math.max(0, expiresAtMs - this.services.now());
    // Node and Bun cannot schedule a single delay beyond the signed 32-bit range, so check again then.
    this.expiryTimer = setTimeout(
      () => (this.services.now() >= expiresAtMs ? void this.stop('expired') : this.armExpiry()),
      Math.min(delay, MAX_TIMER_MS),
    );
  }

  private cleanup(): void {
    clearTimeout(this.expiryTimer);
    for (const call of this.calls.values()) call.controller.abort();
    this.calls.clear();
    for (const handle of this.handles.values()) this.closeFeed(handle);
    this.handles.clear();
    this.vm?.dispose();
  }

  private end(status: Exclude<ScriptStatus, 'running'>, summary: string, data?: unknown, announce = true): void {
    if (this.ending) return;
    this.ending = true;
    this.cleanup();
    this.status = status;
    if (announce) this.emit(status, summary, data);
    else this.lastNotice = { id: this.spec.id, kind: status, summary, atMs: this.services.now() };
    this.services.ended(this);
  }
}
