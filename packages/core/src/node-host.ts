import { execFile, spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { onExit } from 'signal-exit';
import type { Host, RunOptions, RunResult } from './host.js';

const execute = promisify(execFile);
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const GROUP_MONITOR_INTERVAL_MS = 250;
let exiting = false;

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function hasCommandOutput(error: unknown): error is Error & Pick<RunResult, 'stdout' | 'stderr'> {
  return (
    error instanceof Error &&
    'stdout' in error &&
    typeof error.stdout === 'string' &&
    'stderr' in error &&
    typeof error.stderr === 'string'
  );
}

async function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const { timeoutMs = 0, signal, ...execOptions } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be a whole number between 0 and ${MAX_TIMEOUT_MS}`);
  }
  signal?.throwIfAborted();

  try {
    const result = execute(command, [...args], { ...execOptions, encoding: 'utf8', timeout: timeoutMs, signal });
    // Commands do not accept input through this port. Deliver EOF rather than leave their pipe open.
    result.child?.stdin?.end();
    return { ...(await result), exitCode: 0, signal: null };
  } catch (error) {
    signal?.throwIfAborted();
    const code = errorCode(error);
    if (hasCommandOutput(error)) {
      const { stdout, stderr } = error;
      if (typeof code === 'number') return { stdout, stderr, exitCode: code, signal: null };
      if ('signal' in error && typeof error.signal === 'string') {
        if ('killed' in error && error.killed) throw new Error(`no result after ${timeoutMs} ms`, { cause: error });
        return { stdout, stderr, exitCode: null, signal: error.signal as NodeJS.Signals };
      }
    }
    throw error;
  }
}

function signalProcess(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ESRCH') return false;
    if (signal === 0 && code === 'EPERM') return true;
    throw error;
  }
}

export function createNodeHost(): Host {
  return {
    env: process.env,
    argv: process.argv,
    cwd: process.cwd(),
    platform: process.platform,
    pid: process.pid,
    uid: process.getuid?.(),
    homeDir: homedir(),
    tmpDir: tmpdir(),
    now: () => Date.now(),
    fetch: (input, init) => globalThis.fetch(input, init),
    run,
    spawn(command, args, { processGroup, stdin, stdio = 'pipe', ...options }) {
      const detached = processGroup === true && process.platform !== 'win32';
      const child = spawn(command, [...args], {
        ...options,
        stdio: stdio === 'pipe' && stdin === 'ignore' ? ['ignore', 'pipe', 'pipe'] : stdio,
        detached,
      });
      let groupId = child.pid;
      let groupMonitor: ReturnType<typeof setInterval> | undefined;
      function signalGroup(signal: NodeJS.Signals | 0): boolean {
        // On macOS a dying child can wake its shell before the shell receives the group signal.
        if (signal === 'SIGKILL' && process.platform === 'darwin') signalGroup('SIGSTOP');
        if (groupId === undefined) return false;
        try {
          if (signalProcess(-groupId, signal)) return true;
          groupId = undefined;
          clearInterval(groupMonitor);
          return false;
        } catch (error) {
          // macOS returns EPERM for a group containing only zombies. Keep probing until it is reaped.
          if (process.platform === 'darwin' && errorCode(error) === 'EPERM') return false;
          throw error;
        }
      }
      function closeStdio(): void {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      if (detached) {
        child.once('exit', () => {
          // Probe groups that outlive their leaders to limit the window for process group ID reuse.
          if (signalGroup(0)) groupMonitor = setInterval(() => signalGroup(0), GROUP_MONITOR_INTERVAL_MS).unref();
        });
      }
      return {
        get pid() {
          return child.pid;
        },
        onOutput: (stream, handler) => {
          child[stream]?.on('data', handler);
        },
        onSpawn: (handler) => {
          child.once('spawn', handler);
        },
        onExit: (handler) => {
          child.once('exit', (code, signal) => handler(code, signal ?? null));
        },
        onClose: (handler) => {
          child.once('close', (code, signal) => handler(code, signal ?? null));
        },
        onError: (handler) => {
          child.on('error', handler);
        },
        isAlive: () =>
          detached ? signalGroup(0) : child.pid !== undefined && child.exitCode == null && child.signalCode == null,
        kill: (signal) => (detached ? signalGroup(signal) : child.kill(signal)),
        closeStdio,
        dispose: () => {
          groupId = undefined;
          clearInterval(groupMonitor);
          closeStdio();
        },
        unref: () => {
          child.unref();
        },
      };
    },
    isProcessAlive: (pid) => signalProcess(pid, 0),
    onExit(handler) {
      let active = true;
      const unsubscribe = onExit(() => {
        exiting = true;
        if (active) handler();
      });
      return () => {
        if (!active) return;
        active = false;
        // Unsubscribing splices the live list that signal-exit is iterating.
        if (!exiting) unsubscribe();
      };
    },
    setExitCode(code) {
      process.exitCode = code;
    },
    setTitle(title) {
      process.title = title;
    },
  };
}
