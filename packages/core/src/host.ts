export type HostEnvironment = Record<string, string | undefined>;

export interface SpawnOptions {
  readonly cwd?: string;
  readonly env?: HostEnvironment;
  readonly stdio?: 'pipe' | 'ignore';
  readonly stdin?: 'ignore';
  /** Give this child its own process group on POSIX. Signal and probe the group through the returned handle. */
  readonly processGroup?: boolean;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: HostEnvironment;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxBuffer?: number;
  readonly shell?: boolean;
}

export interface RunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SpawnedProcess {
  readonly pid: number | undefined;
  onOutput(stream: 'stdout' | 'stderr', handler: (data: Buffer) => void): void;
  onSpawn(handler: () => void): void;
  onExit(handler: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onClose(handler: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onError(handler: (error: Error) => void): void;
  isAlive(): boolean;
  kill(signal: NodeJS.Signals): boolean;
  /** Release the parent's pipe handles without forgetting the child or its group. */
  closeStdio(): void;
  /** Stop tracking the process and release all pipes. Does not kill the child. */
  dispose(): void;
  unref(): void;
}

export interface Host {
  readonly env: HostEnvironment;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly pid: number;
  readonly uid: number | undefined;
  readonly homeDir: string;
  readonly tmpDir: string;
  now(): number;
  fetch: typeof globalThis.fetch;
  run(command: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  spawn(command: string, args: readonly string[], options: SpawnOptions): SpawnedProcess;
  isProcessAlive(pid: number): boolean;
  onExit(handler: () => void): () => void;
  setExitCode(code: number): void;
  setTitle(title: string): void;
}
