import type { ProcessInfo, ProcessManager, ProcessOutput } from './process-manager.js';

export interface StartBackgroundProcessRequest {
  readonly id: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
}

export type StartBackgroundProcessResult =
  | { readonly ok: true; readonly process: ProcessInfo }
  | { readonly ok: false; readonly error: string };

export interface CheckBackgroundProcessRequest {
  readonly id: string;
  readonly includeStdout?: boolean;
  readonly includeStderr?: boolean;
  readonly tailLines?: number;
  readonly clearBuffer?: boolean;
}

export type CheckBackgroundProcessResult =
  | {
      readonly found: true;
      readonly process: ProcessInfo;
      readonly stdout?: ProcessOutput;
      readonly stderr?: ProcessOutput;
    }
  | { readonly found: false; readonly id: string };

export interface StopBackgroundProcessRequest {
  readonly id: string;
  readonly signal: NodeJS.Signals;
  /** How long to wait for the process group to exit after the signal. */
  readonly timeoutMs: number;
}

export type StopBackgroundProcessResult =
  | {
      readonly found: true;
      /** Whether the managed process or its group was still running when stop was requested. */
      readonly wasRunning: boolean;
      /** Whether the process group is gone by the time the result returns. */
      readonly exited: boolean;
      readonly process: ProcessInfo;
    }
  | { readonly found: false; readonly id: string };

export function startBackgroundProcess(
  processManager: ProcessManager,
  request: StartBackgroundProcessRequest,
): StartBackgroundProcessResult {
  try {
    const process = processManager.spawn({
      id: request.id,
      command: request.command,
      args: request.args,
      cwd: request.cwd,
    });

    return { ok: true, process: process.info };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function checkBackgroundProcess(
  processManager: ProcessManager,
  request: CheckBackgroundProcessRequest,
): Promise<CheckBackgroundProcessResult> {
  const process = processManager.get(request.id);
  if (process === undefined) {
    return { found: false, id: request.id };
  }

  const info = process.info;
  const readOptions = { tail: request.tailLines, clear: request.clearBuffer };
  const [stdout, stderr] = await Promise.all([
    request.includeStdout ? process.readStdout(readOptions) : undefined,
    request.includeStderr ? process.readStderr(readOptions) : undefined,
  ]);
  return { found: true, process: info, stdout, stderr };
}

export async function stopBackgroundProcess(
  processManager: ProcessManager,
  request: StopBackgroundProcessRequest,
): Promise<StopBackgroundProcessResult> {
  const process = processManager.get(request.id);
  if (process === undefined) {
    return { found: false, id: request.id };
  }
  const wasRunning = process.running;
  const exited = await process.stop(request.signal, request.timeoutMs);
  return { found: true, wasRunning, exited, process: process.info };
}
