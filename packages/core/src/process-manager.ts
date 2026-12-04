/**
 * Background process manager.
 *
 * Manages long-lived child processes with lifecycle control, output buffering,
 * and exit tracking. Callers supply the host operations and output buffers.
 *
 * Consumers register callbacks for exit events and can read
 * buffered output on demand.
 */

import type { Host, SpawnedProcess } from './host.js';

export const PROCESS_STOP_GRACE_MS = 5_000;
const PROCESS_STOP_POLL_MS = 25;

// ─── Types ──────────────────────────────────────────────────────

export interface SpawnOptions {
  /** Unique identifier for this process. */
  readonly id: string;
  /** Command to execute. */
  readonly command: string;
  /** Command arguments. */
  readonly args?: readonly string[];
  /** Working directory. */
  readonly cwd?: string;
}

export interface ReadOutputOptions {
  /** Only return the last N lines. */
  readonly tail?: number;
  /** Start a fresh buffer for the stream after reading. */
  readonly clear?: boolean;
}

export type ProcessOutputStream = 'stdout' | 'stderr';

type ProcessOutputFile =
  | { readonly kind: 'saved'; readonly path: string }
  | { readonly kind: 'failed'; readonly error: string };

/** Holds one stream's output. */
export interface ProcessOutputBuffer {
  append(data: Buffer): void;
  finish(): void;
  snapshot(): {
    readonly content: string;
    readonly truncation: { readonly truncated: boolean; readonly totalLines: number; readonly totalBytes: number };
    readonly fullOutputFile: ProcessOutputFile | undefined;
  };
  closeTempFile(): Promise<void>;
}

export type CreateProcessOutputBuffer = (processId: string, stream: ProcessOutputStream) => ProcessOutputBuffer;

export interface ProcessManagerOptions {
  readonly host: Pick<Host, 'spawn' | 'env' | 'onExit'>;
  readonly createOutputBuffer: CreateProcessOutputBuffer;
}

export interface ProcessOutput {
  /** The buffered tail of the stream, without a final newline. */
  readonly text: string;
  readonly totalLines: number;
  readonly totalBytes: number;
  /** Whether `text` leaves out earlier output. */
  readonly truncated: boolean;
  /** Where the complete stream was saved, or why saving it failed. */
  readonly fullOutputFile?: ProcessOutputFile;
}

export interface ProcessInfo {
  readonly id: string;
  readonly pid: number | undefined;
  readonly running: boolean;
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
}

// ─── ManagedProcess ─────────────────────────────────────────────

type ExitHandler = (code: number | null, signal: string | null) => void;

export class ManagedProcess {
  readonly id: string;
  private process: SpawnedProcess | null = null;
  private leaderExit?: { code: number | null; signal: string | null };
  private pendingCompletion = false;

  private readonly createOutputBuffer: CreateProcessOutputBuffer;
  private stdoutBuffer: ProcessOutputBuffer;
  private stderrBuffer: ProcessOutputBuffer;
  private outputFilesClosing?: Promise<unknown>;

  private readonly exitHandlers = new Set<ExitHandler>();

  constructor(id: string, createOutputBuffer: CreateProcessOutputBuffer) {
    this.id = id;
    this.createOutputBuffer = createOutputBuffer;
    this.stdoutBuffer = createOutputBuffer(id, 'stdout');
    this.stderrBuffer = createOutputBuffer(id, 'stderr');
  }

  get pid(): number | undefined {
    return this.running ? this.process?.pid : undefined;
  }

  get running(): boolean {
    return this.pendingCompletion || this.process?.isAlive() === true;
  }

  get exitCode(): number | null {
    return this.leaderExit?.code ?? null;
  }

  get exitSignal(): string | null {
    return this.leaderExit?.signal ?? null;
  }

  get info(): ProcessInfo {
    const running = this.running;
    return {
      id: this.id,
      pid: running ? this.process?.pid : undefined,
      running,
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
    };
  }

  /** Register an exit handler and return its unsubscribe function. */
  onExit(handler: ExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  /** Read buffered stdout. */
  readStdout(options?: ReadOutputOptions): Promise<ProcessOutput> {
    return this.readStream('stdout', options);
  }

  /** Read buffered stderr. */
  readStderr(options?: ReadOutputOptions): Promise<ProcessOutput> {
    return this.readStream('stderr', options);
  }

  /** Signal the process group, even if its leader already exited. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.process?.kill(signal);
  }

  /** Send a signal and wait up to the timeout for the group to exit, not for its output. */
  async stop(signal: NodeJS.Signals, timeoutMs: number): Promise<boolean> {
    if (!this.running) return true;
    this.kill(signal);

    const stopped = () => this.leaderExit !== undefined && this.process?.isAlive() !== true;
    return new Promise<boolean>((resolve) => {
      let poll: ReturnType<typeof setTimeout> | undefined;
      const finish = (exited: boolean) => {
        clearTimeout(deadline);
        clearTimeout(poll);
        unsubscribe();
        if (exited) this.pendingCompletion = false;
        resolve(exited);
      };
      const check = () => {
        clearTimeout(poll);
        if (stopped()) finish(true);
        else poll = setTimeout(check, PROCESS_STOP_POLL_MS);
      };
      const deadline = setTimeout(() => finish(stopped()), timeoutMs);
      const unsubscribe = this.onExit(check);
      check();
    });
  }

  /**
   * Start the process. Called by ProcessManager — not intended for direct use.
   * @internal
   */
  _start(host: Pick<Host, 'spawn' | 'env'>, options: SpawnOptions): void {
    if (this.running) return;

    const proc = host.spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: host.env,
      processGroup: true,
    });

    this.process = proc;
    this.pendingCompletion = true;

    proc.onOutput('stdout', (data) => this.stdoutBuffer.append(data));
    proc.onOutput('stderr', (data) => this.stderrBuffer.append(data));
    proc.onExit((code, signal) => {
      this.leaderExit = { code, signal };
    });
    proc.onClose((code, signal) => {
      void this.settle(code, signal);
    });

    // The following 'close' event reports a spawn failure with the negative error number.
    proc.onError((err) => {
      this.stderrBuffer.append(Buffer.from(`spawn error: ${err.message}\n`));
    });
  }

  // The exit handlers notify the model, which may then read a full-output file, so the files are
  // flushed first.
  private async settle(code: number | null, signal: string | null): Promise<void> {
    this.leaderExit = { code, signal };
    if (!this.process?.isAlive()) this.process = null;
    this.stdoutBuffer.finish();
    this.stderrBuffer.finish();
    this.outputFilesClosing = Promise.allSettled([
      this.stdoutBuffer.closeTempFile(),
      this.stderrBuffer.closeTempFile(),
    ]);
    await this.outputFilesClosing;
    this.pendingCompletion = false;
    for (const handler of this.exitHandlers) handler(code, signal);
    this.exitHandlers.clear();
  }

  private async readStream(stream: ProcessOutputStream, options?: ReadOutputOptions): Promise<ProcessOutput> {
    const buffer = stream === 'stdout' ? this.stdoutBuffer : this.stderrBuffer;
    if (options?.clear) {
      const fresh = this.createOutputBuffer(this.id, stream);
      if (stream === 'stdout') this.stdoutBuffer = fresh;
      else this.stderrBuffer = fresh;

      if (this.outputFilesClosing) {
        fresh.finish();
        await this.outputFilesClosing;
      } else {
        buffer.finish();
        await buffer.closeTempFile();
      }
    }
    return readOutput(buffer, options);
  }
}

function readOutput(buffer: ProcessOutputBuffer, options?: ReadOutputOptions): ProcessOutput {
  const { content, truncation, fullOutputFile } = buffer.snapshot();
  const text = content.endsWith('\n') ? content.slice(0, -1) : content;
  return {
    text: options?.tail ? text.split('\n').slice(-options.tail).join('\n') : text,
    totalLines: truncation.totalLines,
    totalBytes: truncation.totalBytes,
    truncated: truncation.truncated,
    ...(fullOutputFile === undefined ? {} : { fullOutputFile }),
  };
}

// ─── ProcessManager ─────────────────────────────────────────────

export class ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();
  private removeExitHook?: () => void;

  constructor(private readonly options: ProcessManagerOptions) {}

  /**
   * Spawn a new managed process. Its ID remains in use until the previous process and its group exit.
   */
  spawn(options: SpawnOptions): ManagedProcess {
    if (this.processes.get(options.id)?.running) {
      throw new Error(`Process "${options.id}" is already running. Wait for it to exit or use a different ID.`);
    }

    // Register cleanup before starting a group that won't receive the CLI's signals.
    this.removeExitHook ??= this.options.host.onExit(() => {
      for (const proc of this.processes.values()) proc.kill('SIGKILL');
    });
    const managed = new ManagedProcess(options.id, this.options.createOutputBuffer);
    managed._start(this.options.host, options);
    this.processes.set(options.id, managed);
    return managed;
  }

  /** Get a managed process by ID. */
  get(id: string): ManagedProcess | undefined {
    return this.processes.get(id);
  }

  /** Stop all managed groups in parallel, then force-kill any that did not exit. */
  async shutdown(): Promise<void> {
    await Promise.all(
      Array.from(this.processes.values(), async (proc) => {
        if (!(await proc.stop('SIGTERM', PROCESS_STOP_GRACE_MS))) proc.kill('SIGKILL');
      }),
    );
    this.removeExitHook?.();
    this.removeExitHook = undefined;
  }
}
