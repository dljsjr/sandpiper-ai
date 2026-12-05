import type { Host, SpawnedProcess } from './host.js';

const MAX_ARG_BYTES = 64 * 1024;

export function parseMonitorCommand(command: unknown, args: unknown): { command: string; args: string[] } {
  if (
    typeof command !== 'string' ||
    command.length > 4096 ||
    Buffer.byteLength(command) > 4096 ||
    !command.trim() ||
    command.includes('\0')
  ) {
    throw new TypeError('Command must be a nonempty string without NUL bytes and within the size limit');
  }
  if (args === undefined) return { command, args: [] };
  if (!Array.isArray(args) || args.length > 256)
    throw new TypeError('Command args must be an array of up to 256 strings');
  let remaining = MAX_ARG_BYTES;
  const parsed: string[] = [];
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > remaining || arg.includes('\0')) {
      throw new TypeError('Command args must be strings without NUL bytes and within the size limit');
    }
    remaining -= Buffer.byteLength(arg);
    if (remaining < 0) throw new TypeError('Command args exceed the size limit');
    parsed.push(arg);
  }
  return { command, args: parsed };
}

type ProcessHost = Pick<Host, 'env' | 'platform' | 'spawn'>;

export function spawnMonitorProcess(
  host: ProcessHost,
  cwd: string,
  command: string,
  args: readonly string[],
): SpawnedProcess {
  if (host.platform === 'win32') throw new Error('Monitor processes require a POSIX process group');
  try {
    return host.spawn(command, args, { cwd, env: host.env, processGroup: true, stdin: 'ignore' });
  } catch {
    throw new Error('Monitor could not start the command');
  }
}

export function stopMonitorProcess(child: SpawnedProcess): void {
  try {
    child.kill('SIGKILL');
  } catch (error) {
    // A failed signal must not leave pipes open or forget the group before shutdown can retry.
    child.closeStdio();
    throw error;
  }
  child.dispose();
}

interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export function execMonitorProcess(
  host: ProcessHost & Pick<Host, 'onExit'>,
  cwd: string,
  command: string,
  args: readonly string[],
  byteLimit: number,
  signal: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawnMonitorProcess(host, cwd, command, args);
    const output = {
      stdout: Buffer.allocUnsafe(byteLimit),
      stderr: Buffer.allocUnsafe(byteLimit),
    };
    const sizes = { stdout: 0, stderr: 0 };
    let settled = false;

    const removeExit = host.onExit(() => {
      if (settled) stop();
      else fail(new Error('Monitor process stopped at shutdown'));
    });
    const onAbort = () => fail(signal.reason);

    function finish(): boolean {
      if (settled) return false;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      return true;
    }

    function stop(): boolean {
      try {
        stopMonitorProcess(child);
        removeExit();
        return true;
      } catch {
        return false;
      }
    }

    function fail(error: Error): void {
      if (!finish()) return;
      reject(stop() ? error : new Error('Monitor could not stop the command'));
    }

    signal.addEventListener('abort', onAbort, { once: true });
    child.onError(() => fail(new Error('Monitor could not run the command')));
    child.onExit(() => {
      if (settled) return;
      // Waiting for close first would hang if a surviving descendant inherited either pipe.
      try {
        child.kill('SIGKILL');
      } catch {
        fail(new Error('Monitor could not stop the command'));
      }
    });
    child.onClose((exitCode) => {
      if (exitCode === null) {
        fail(new Error('Monitor command was terminated by a signal'));
        return;
      }
      if (!finish()) return;
      removeExit();
      child.dispose();
      resolve({
        stdout: output.stdout.toString('utf8', 0, sizes.stdout),
        stderr: output.stderr.toString('utf8', 0, sizes.stderr),
        exitCode,
      });
    });
    for (const stream of ['stdout', 'stderr'] as const) {
      child.onOutput(stream, (chunk) => {
        if (settled) return;
        if (sizes.stdout + sizes.stderr + chunk.length > byteLimit) {
          fail(new RangeError('Monitor command output exceeds the size limit'));
          return;
        }
        chunk.copy(output[stream], sizes[stream]);
        sizes[stream] += chunk.length;
      });
    }
  });
}
