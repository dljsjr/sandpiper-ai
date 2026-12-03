import { execFile, spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { Host, RunOptions, RunResult } from './host.js';

const execute = promisify(execFile);
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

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
    spawn(command, args, options) {
      const child = spawn(command, [...args], { ...options, stdio: options.stdio ?? 'pipe' });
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
        onClose: (handler) => {
          child.once('close', (code, signal) => handler(code, signal ?? null));
        },
        onError: (handler) => {
          child.on('error', handler);
        },
        kill: (signal) => child.kill(signal),
        unref: () => {
          child.unref();
        },
      };
    },
    isProcessAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ESRCH') return false;
        if (code === 'EPERM') return true;
        throw error;
      }
    },
    onExit(handler) {
      process.once('exit', handler);
      return () => {
        process.off('exit', handler);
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
