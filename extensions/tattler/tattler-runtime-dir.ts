import { mkdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import sanitize from 'sanitize-filename';
import type { Host } from '../../packages/core/src/host.js';
import { errorMessage, isRecord } from '../../packages/core/src/utils.js';
import type { TattlerRuntimeDirWarning } from './tattler-outcome.js';

// runtime directory constants
const TATTLER_RUNTIME_NAMESPACE_ENV_KEY = 'TATTLER_RUNTIME_NAMESPACE';
const PI_PACKAGE_DIR_ENV_KEY = 'PI_PACKAGE_DIR';
const XDG_RUNTIME_DIR_ENV_KEY = 'XDG_RUNTIME_DIR';
const DEFAULT_RUNTIME_NAMESPACE = 'pi';
const NON_HARNESS_PROCESS_TITLES = new Set(['bun', 'node', 'npm', 'pnpm', 'yarn', 'vitest', 'tsx', 'ts-node']);

export async function firstDefined<T>(candidates: Array<() => Promise<T>>): Promise<T> {
  for (const candidate of candidates) {
    try {
      return await candidate();
    } catch {
      // Try the next candidate. The caller only needs the first usable runtime directory.
    }
  }
  throw new Error("Couldn't locate a usable runtime directory base!");
}

// ============================================================================
// Runtime Directory Helpers
// ============================================================================
//#region Runtime Directory Helpers
interface PiConfigMetadata {
  readonly configDir?: string;
  readonly name?: string;
}

function normalizeRuntimeNamespace(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  const namespace = sanitize(trimmed.replace(/^\.+/, ''));
  return namespace.length > 0 ? namespace : undefined;
}

function namespaceFromConfigDir(configDir: string | undefined): string | undefined {
  const dirName = configDir === undefined ? undefined : basename(configDir);
  return normalizeRuntimeNamespace(dirName);
}

async function readPiConfigMetadata(packageDir: string | undefined): Promise<PiConfigMetadata | undefined> {
  if (!packageDir?.trim()) {
    return undefined;
  }

  try {
    const packageJson = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8')) as unknown;
    if (!isRecord(packageJson) || !isRecord(packageJson.piConfig)) {
      return undefined;
    }

    return {
      configDir: typeof packageJson.piConfig.configDir === 'string' ? packageJson.piConfig.configDir : undefined,
      name: typeof packageJson.piConfig.name === 'string' ? packageJson.piConfig.name : undefined,
    };
  } catch {
    return undefined;
  }
}

function namespaceFromProcessTitle(processTitle: string): string | undefined {
  const title = basename(processTitle).trim();
  if (!title || /\s/.test(title)) {
    return undefined;
  }

  const namespace = normalizeRuntimeNamespace(title);
  if (namespace === undefined || NON_HARNESS_PROCESS_TITLES.has(namespace)) {
    return undefined;
  }

  return namespace;
}

async function harnessConfigName(env: NodeJS.ProcessEnv, processTitle: string): Promise<string> {
  const packagePiConfig = await readPiConfigMetadata(env[PI_PACKAGE_DIR_ENV_KEY]);

  return (
    normalizeRuntimeNamespace(env[TATTLER_RUNTIME_NAMESPACE_ENV_KEY]) ??
    namespaceFromConfigDir(packagePiConfig?.configDir) ??
    normalizeRuntimeNamespace(packagePiConfig?.name) ??
    namespaceFromProcessTitle(processTitle) ??
    DEFAULT_RUNTIME_NAMESPACE
  );
}

export async function checkRuntimeDir(tattlerRuntimeDir: string): Promise<boolean> {
  return (tattlerRuntimeDir && (await stat(tattlerRuntimeDir, { throwIfNoEntry: false }))?.isDirectory()) || false;
}

async function ensureDirectory(path: string | undefined): Promise<string> {
  if (!path) throw new Error('Runtime directory not specified');
  await mkdir(path, { recursive: true });
  return path;
}

async function existingDirectory(path: string | undefined): Promise<string> {
  if (path === undefined || !(await checkRuntimeDir(path))) throw new Error('No per-user runtime directory');
  return path;
}

// `XDG_RUNTIME_DIR` is the only XDG basedir spec member that doesn't have a default fallback.
// It does provide guidance on how to fall back, though.
// To be a "good citizen" various OS's, we have decided on the following policy for selecting
// a runtime dir, based on documentation from the various OS's:
//
// - If `XDG_RUNTIME_DIR` is set, we use `${XDG_RUNTIME_DIR}/<harness_name>`; even on macOS.
// - If it is *not* set, we branch based on OS:
//   - on macOS, we use the `tmpdir` as the root before the harness name dir, which maps to `/var/folders/.../.../T`.
//     It's stable based on the logged in user, and is meant to be used for runtime stuff like sockets.
//   - on Linux, we attempt to use `/run/user/<uid>/<harness_name>`, as this is a common convention.
//   - In the event that either of the above fail, we fall back to `${TMPDIR:-/tmp}/<harness_name>`
export async function resolveTattlerRuntimeDir(
  host: Pick<Host, 'env' | 'platform' | 'tmpDir'>,
  paths: { readonly processTitle: string; readonly userRunDir: string | undefined; readonly fallbackTmpDir: string },
  reportUnavailable: (outcome: TattlerRuntimeDirWarning) => void,
): Promise<string | undefined> {
  try {
    const base = await firstDefined([
      () => ensureDirectory(host.env[XDG_RUNTIME_DIR_ENV_KEY]),
      host.platform === 'darwin' ? () => ensureDirectory(host.tmpDir) : () => existingDirectory(paths.userRunDir),
      () => ensureDirectory(host.env.TMPDIR || paths.fallbackTmpDir),
    ]);

    const runtimeDir = join(base, await harnessConfigName(host.env, paths.processTitle));
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    return runtimeDir;
  } catch (error) {
    reportUnavailable({
      domain: 'tattler',
      kind: 'runtime-dir-unavailable',
      level: 'warning',
      cause: errorMessage(error),
    });
  }
}
//#endregion
