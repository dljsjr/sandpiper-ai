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
