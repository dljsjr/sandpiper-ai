import { createHash } from 'node:crypto';
import type { SandpiperSecretMask } from '../../packages/core/src/secret-channel.js';
import {
  ONEPASSWORD_EXPORTS_ENV,
  SECRET_EXPORT_MARKER_ALIASES,
  SECRET_EXPORT_MARKERS,
} from '../../packages/core/src/secret-exports.js';

const reservedNames = new Set<string>([...SECRET_EXPORT_MARKERS, ...SECRET_EXPORT_MARKER_ALIASES]);

export type EnvironmentSnapshot = ReadonlyMap<string, string>;

export const EMPTY_SNAPSHOT: EnvironmentSnapshot = new Map();

export interface EnvironmentSync {
  readonly snapshot: EnvironmentSnapshot;
  readonly changed: readonly SandpiperSecretMask[];
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function syncEnvironment(
  previous: EnvironmentSnapshot,
  variables: readonly SandpiperSecretMask[],
  env: NodeJS.ProcessEnv,
): EnvironmentSync {
  if (
    variables.some(
      ({ name, value }) =>
        !name || /[,=]/.test(name) || name.includes('\u0000') || reservedNames.has(name) || value.includes('\u0000'),
    )
  ) {
    throw new Error('The 1Password Environment contains a variable that Sandpiper cannot export.');
  }
  const snapshot = new Map(variables.map(({ name, value }) => [name, hash(value)]));
  const changed = variables.filter(({ name }) => previous.get(name) !== snapshot.get(name));
  for (const { name, value } of changed) env[name] = value;
  for (const name of previous.keys()) if (!snapshot.has(name)) delete env[name];
  if (snapshot.size > 0) env[ONEPASSWORD_EXPORTS_ENV] = [...snapshot.keys()].join(',');
  else delete env[ONEPASSWORD_EXPORTS_ENV];
  return { snapshot, changed };
}
