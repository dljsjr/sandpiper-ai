import { readFileSync, unlinkSync } from 'node:fs';
import { lstat, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join, normalize } from 'node:path';
import sanitize from 'sanitize-filename';
import type { Host } from '../../packages/core/src/host.js';
import { errorMessage, isRecord } from '../../packages/core/src/utils.js';
import type { probeSocket as nodeProbeSocket } from './tattler-ipc';
import type { TattlerOutcome } from './tattler-outcome.js';
import { buildMessage, serializeToJsonl, type TattlerIdentityV0 } from './tattler-protocol';
import { checkRuntimeDir } from './tattler-runtime-dir';

type SkippedIdentityFile = Extract<TattlerOutcome, { kind: 'identity-file-skipped' }>;

async function identityFromIdFile(
  identityFile: string,
  probeSocket: typeof nodeProbeSocket,
): Promise<TattlerIdentityV0 | SkippedIdentityFile | undefined> {
  const fileStat = await stat(identityFile, { throwIfNoEntry: false });
  if (!fileStat) {
    return;
  }

  try {
    const fromJson: unknown = JSON.parse(await readFile(identityFile, { encoding: 'utf8' }));

    if (
      !isRecord(fromJson) ||
      typeof fromJson.name !== 'string' ||
      typeof fromJson.socketPath !== 'string' ||
      typeof fromJson.shortId !== 'string'
    )
      throw new Error('Invalid Tattler identity file');
    const { name, socketPath, shortId } = fromJson;
    if ((await probeSocket(socketPath)) === 'alive')
      return buildMessage('tattler.identity.v0', { name, socketPath, shortId });
  } catch (err) {
    return {
      domain: 'tattler',
      kind: 'identity-file-skipped',
      level: 'warning',
      path: identityFile,
      cause: errorMessage(err),
    };
  }
}

async function identityFromSocket(
  socketPath: string,
  probeSocket: typeof nodeProbeSocket,
): Promise<TattlerIdentityV0 | undefined> {
  if ((await probeSocket(socketPath)) !== 'alive') return;

  const shortId = basename(socketPath, extname(socketPath));
  return buildMessage('tattler.identity.v0', {
    socketPath,
    shortId,
    name: `session:${shortId}`,
  });
}

export async function listPeerSockets(
  tattlerRuntimeDir: string,
  ownIdentity: TattlerIdentityV0,
  probeSocket: typeof nodeProbeSocket,
): Promise<{ readonly peers: TattlerIdentityV0[]; readonly warnings: SkippedIdentityFile[] }> {
  const peers: TattlerIdentityV0[] = [];
  const warnings: SkippedIdentityFile[] = [];
  if (!(await checkRuntimeDir(tattlerRuntimeDir))) return { peers, warnings };

  const socketFiles = new Set<string>();
  const identityFiles = new Set<string>();
  for (const entry of await readdir(tattlerRuntimeDir, { withFileTypes: true })) {
    const normalizedEntryPath = normalize(join(tattlerRuntimeDir, entry.name));
    if (entry.isSocket()) {
      if (normalizedEntryPath !== ownIdentity.socketPath) {
        socketFiles.add(normalizedEntryPath);
      }
    } else if (extname(entry.name) === '.id') {
      identityFiles.add(normalizedEntryPath);
    }
  }

  for (const idFile of identityFiles) {
    const id = await identityFromIdFile(idFile, probeSocket);
    if (!id) continue;
    if ('kind' in id) {
      warnings.push(id);
    } else if (normalize(id.socketPath) !== ownIdentity.socketPath) {
      socketFiles.delete(id.socketPath);
      peers.push(id);
    }
  }

  for (const socketPath of socketFiles) {
    const id = await identityFromSocket(socketPath, probeSocket);
    if (id) peers.push(id);
  }

  return { peers, warnings };
}

export interface SweepDeadEndpointsOptions {
  /**
   * Files younger than this are kept: a session creates its socket file when it binds, a moment
   * before it listens, and a probe in between is refused.
   */
  readonly minAgeMs: number;
}

/**
 * Removes the socket files no process listens on, and the identity files that point at a missing
 * or dead socket, so sessions that exited without session_shutdown (SIGKILL, process.exit) do not
 * leave them behind. Returns the removed paths.
 */
export async function sweepDeadEndpoints(
  tattlerRuntimeDir: string,
  options: SweepDeadEndpointsOptions & Pick<Host, 'now'> & { readonly probeSocket: typeof nodeProbeSocket },
): Promise<string[]> {
  const isOldEnough = async (path: string): Promise<boolean> => {
    const fileStat = await lstat(path).catch(() => undefined);
    return fileStat !== undefined && options.now() - fileStat.mtimeMs >= options.minAgeMs;
  };
  const remove = (path: string): Promise<string | undefined> =>
    unlink(path).then(
      () => path,
      () => undefined,
    );

  const entries = await readdir(tattlerRuntimeDir, { withFileTypes: true });
  const sockets = entries.filter((entry) => entry.isSocket()).map((entry) => join(tattlerRuntimeDir, entry.name));
  const identityFiles = entries
    .filter((entry) => entry.isFile() && extname(entry.name) === '.id')
    .map((entry) => join(tattlerRuntimeDir, entry.name));

  const removedSockets = await Promise.all(
    sockets.map(async (path) =>
      (await isOldEnough(path)) && (await options.probeSocket(path)) === 'refused' ? remove(path) : undefined,
    ),
  );
  const removedIdentityFiles = await Promise.all(
    identityFiles.map(async (path) => {
      if (!(await isOldEnough(path))) return undefined;
      const socketPath = await readIdentitySocketPath(path);
      if (socketPath === undefined) return undefined;
      const socketGone = (await stat(socketPath, { throwIfNoEntry: false })) === undefined;
      return socketGone || (await options.probeSocket(socketPath)) === 'refused' ? remove(path) : undefined;
    }),
  );
  return [...removedSockets, ...removedIdentityFiles].filter((path): path is string => path !== undefined);
}

async function readIdentitySocketPath(identityFile: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(identityFile, { encoding: 'utf8' }));
    if (parsed && typeof parsed === 'object' && 'socketPath' in parsed && typeof parsed.socketPath === 'string') {
      return parsed.socketPath;
    }
  } catch {}
  return undefined;
}

/** The identity file for a name, or undefined when the name leaves no usable file name (such as `..` or `con`). */
export function identityFilePathFor(tattlerRuntimeDir: string, name: string): string | undefined {
  const stem = sanitize(name);
  return stem === '' ? undefined : normalize(join(tattlerRuntimeDir, `${stem}.id`));
}

/**
 * Whether another session that may still be running holds this identity file: it names a socket
 * other than ours that exists and does not refuse connections. Names that sanitize to the same
 * file name count as the same name.
 */
export async function isIdentityFileHeldByLivePeer(
  identityFile: string,
  ownSocketPath: string,
  probeSocket: typeof nodeProbeSocket,
): Promise<boolean> {
  const socketPath = await readIdentitySocketPath(identityFile);
  if (socketPath === undefined || normalize(socketPath) === ownSocketPath) return false;
  if ((await stat(socketPath, { throwIfNoEntry: false })) === undefined) return false;
  return (await probeSocket(socketPath)) !== 'refused';
}

/** Writes the identity file through a temporary file and a rename, so a reader never sees it half written. */
export async function writeIdentityFile(
  identityFile: string,
  identity: TattlerIdentityV0,
  { pid }: Pick<Host, 'pid'>,
): Promise<void> {
  const temporary = `${identityFile}.${pid}.tmp`;
  try {
    await writeFile(temporary, serializeToJsonl(identity), { mode: 0o644 });
    await rename(temporary, identityFile);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Removes the identity file only while it still names our socket. Synchronous, for the exit event. */
export function removeIdentityFileIfOwn(identityFile: string, ownSocketPath: string): void {
  try {
    const parsed: unknown = JSON.parse(readFileSync(identityFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && 'socketPath' in parsed && parsed.socketPath === ownSocketPath) {
      unlinkSync(identityFile);
    }
  } catch {}
}
