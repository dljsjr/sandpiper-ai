import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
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

export interface PiEnvironmentOptions {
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

function restoreGitHubOriginals(env: NodeJS.ProcessEnv, raw: string): Set<string> {
  const invalid = new Error(`Invalid inherited ${GITHUB_ORIGINALS_ENV} marker.`);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw invalid;
  }
  if (
    !isRecord(data) ||
    (data.GIT_CONFIG_COUNT !== null && typeof data.GIT_CONFIG_COUNT !== 'string') ||
    (data.JJ_CONFIG !== null && typeof data.JJ_CONFIG !== 'string')
  )
    throw invalid;
  const originals = { GIT_CONFIG_COUNT: data.GIT_CONFIG_COUNT, JJ_CONFIG: data.JJ_CONFIG };
  for (const [name, value] of Object.entries(originals)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return new Set(Object.keys(originals));
}

export function clearInheritedSecretExports(env: NodeJS.ProcessEnv): void {
  const originals = env[GITHUB_ORIGINALS_ENV];
  const restored = originals === undefined ? undefined : restoreGitHubOriginals(env, originals);
  for (const name of env[GITHUB_EXPORTS_ENV]?.split(',') ?? []) {
    if (name && !restored?.has(name)) removeVariableAndAlias(env, name);
  }
  for (const name of env[ONEPASSWORD_EXPORTS_ENV]?.split(',') ?? []) {
    if (name) removeVariableAndAlias(env, name);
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
  env.AGENT_JOURNAL_DIR ??= resolve(process.cwd(), '.sandpiper');
  env.SANDPIPER_CODING_AGENT_PACKAGE = options.packageDir;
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
