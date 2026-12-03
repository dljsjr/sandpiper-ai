import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Host } from '../core/src/host.js';
import {
  GITHUB_CONFIG_PATHS,
  GITHUB_EXPORTS_ENV,
  GITHUB_ORIGINALS_ENV,
  ONEPASSWORD_EXPORTS_ENV,
  SECRET_EXPORT_MARKER_ALIASES,
  SECRET_EXPORT_MARKERS,
} from '../core/src/secret-exports.js';
import { isRecord } from '../core/src/utils.js';

export interface StandalonePaths {
  readonly packageDir: string;
}

export interface ResolveStandalonePathsOptions {
  readonly startDir: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface PiMetadata {
  readonly packageDir: string;
  readonly version: string;
}

export function resolvePiMetadata(): PiMetadata {
  const piDistDir = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  const packageDir = dirname(piDistDir);
  const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8')) as { version: string };
  return { packageDir, version };
}

export interface PiEnvironmentOptions {
  readonly cwd: string;
  readonly packageDir: string;
  readonly piPackageDir: string;
  readonly piVersion: string;
}

const EXEMPT_PI_VARS = new Set([
  'PI_CODING_AGENT_PACKAGE',
  'PI_CODING_AGENT_VERSION',
  'PI_PACKAGE_DIR',
  ...SECRET_EXPORT_MARKER_ALIASES,
]);

function removeVariableAndAlias(env: NodeJS.ProcessEnv, name: string): void {
  delete env[name];
  if (name.startsWith('SANDPIPER_')) delete env[`PI_${name.slice(10)}`];
  else if (name.startsWith('PI_')) delete env[`SANDPIPER_${name.slice(3)}`];
}

function parseGitHubOriginals(raw: string): ReadonlyMap<string, string> {
  const invalid = new Error(`Invalid inherited ${GITHUB_ORIGINALS_ENV} marker.`);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw invalid;
  }
  if (!isRecord(data)) throw invalid;
  const paths = new Map<string, string>();
  for (const name of GITHUB_CONFIG_PATHS) {
    const value = data[name];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw invalid;
    paths.set(name, value);
  }
  return paths;
}

function scrubOnePasswordGitConfig(env: NodeJS.ProcessEnv, names: Set<string>): void {
  const indices = new Set<string>();
  for (const name of names) {
    const index = /^GIT_CONFIG_(?:KEY|VALUE)_(\d+)$/.exec(name)?.[1];
    if (index !== undefined) {
      indices.add(index);
      names.delete(name);
    }
  }
  const countOwned = names.delete('GIT_CONFIG_COUNT');
  if (!countOwned && !indices.size) return;
  const rawCount = env.GIT_CONFIG_COUNT || '0';
  const count = Number(rawCount);
  if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(count)) throw new Error('Invalid inherited GIT_CONFIG_COUNT.');
  const retained: Array<readonly [string, string]> = [];
  for (let i = 0; i < count; i++) {
    if (indices.has(String(i))) continue;
    const key = env[`GIT_CONFIG_KEY_${i}`];
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (key === undefined || value === undefined) throw new Error('Invalid inherited Git configuration pair.');
    retained.push([key, value]);
  }
  for (const index of indices) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  retained.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  for (let i = retained.length; i < count; i++) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  if (retained.length || (!countOwned && env.GIT_CONFIG_COUNT !== undefined))
    env.GIT_CONFIG_COUNT = String(retained.length);
  else delete env.GIT_CONFIG_COUNT;
}

export function clearInheritedSecretExports(env: NodeJS.ProcessEnv): void {
  const github = new Set(env[GITHUB_EXPORTS_ENV]?.split(',').filter(Boolean));
  const onePassword = new Set(env[ONEPASSWORD_EXPORTS_ENV]?.split(',').filter(Boolean));
  const raw = env[GITHUB_ORIGINALS_ENV];
  const originals = raw === undefined ? undefined : parseGitHubOriginals(raw);
  scrubOnePasswordGitConfig(env, onePassword);
  for (const name of new Set([...github, ...onePassword])) removeVariableAndAlias(env, name);
  if (originals) {
    for (const [name, value] of originals) {
      if (github.has(name) && !onePassword.has(name)) env[name] = value;
    }
  }
  for (const name of [...SECRET_EXPORT_MARKERS, ...SECRET_EXPORT_MARKER_ALIASES]) delete env[name];
}

export function findPackageRoot(startDir: string, packageName: string): string {
  let dir = resolve(startDir);
  while (dir !== dirname(dir)) {
    const packageJsonPath = join(dir, 'package.json');
    if (existsSync(packageJsonPath)) {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { name?: string };
      if (packageJson.name === packageName) {
        return dir;
      }
    }
    dir = dirname(dir);
  }
  throw new Error(`Unable to find package root for ${packageName} from ${startDir}`);
}

export function resolveStandalonePaths(options: ResolveStandalonePathsOptions): StandalonePaths {
  const packageDir = options.env.SANDPIPER_STANDALONE_PACKAGE_DIR
    ? resolve(options.env.SANDPIPER_STANDALONE_PACKAGE_DIR)
    : findPackageRoot(options.startDir, 'sandpiper-ai-cli');
  return { packageDir };
}

export function configurePiEnvironment(options: PiEnvironmentOptions, env: NodeJS.ProcessEnv): void {
  env.PI_CODING_AGENT_PACKAGE = options.piPackageDir;
  env.PI_CODING_AGENT_VERSION = options.piVersion;
  env.PI_PACKAGE_DIR = options.packageDir;
  env.AGENT_JOURNAL_DIR ??= resolve(options.cwd, '.sandpiper');
  env.SANDPIPER_CODING_AGENT_PACKAGE = options.packageDir;
}

export function configureCliPackageEnvironment(
  host: Pick<Host, 'cwd' | 'env'>,
  startDir: string,
  pi: PiMetadata,
): void {
  const { packageDir } = resolveStandalonePaths({ startDir, env: host.env });
  configurePiEnvironment({ cwd: host.cwd, packageDir, piPackageDir: pi.packageDir, piVersion: pi.version }, host.env);
  mirrorPiSandpiperEnvironment(host.env);
}

export function mirrorPiSandpiperEnvironment(env: NodeJS.ProcessEnv): void {
  for (const [key, val] of Object.entries(env)) {
    if (!key.startsWith('PI_') || EXEMPT_PI_VARS.has(key) || val === undefined) continue;
    const sandpiperKey = `SANDPIPER_${key.slice(3)}`;
    if (env[sandpiperKey] === undefined) {
      env[sandpiperKey] = val;
    }
  }

  for (const [key, val] of Object.entries(env)) {
    if (!key.startsWith('SANDPIPER_') || val === undefined) continue;
    const piKey = `PI_${key.slice(10)}`;
    if (EXEMPT_PI_VARS.has(piKey)) continue;
    env[piKey] = val;
  }
}
