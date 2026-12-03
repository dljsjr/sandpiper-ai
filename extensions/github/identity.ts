import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { emitSecretMask, requestSecret, type SecretEventBus } from '../../packages/core/src/secret-channel.js';
import { isRecord } from '../../packages/core/src/utils.js';

export class GitHubIdentityError extends Error {
  constructor(
    message: string,
    readonly rollbackCleanupFailed = false,
  ) {
    super(message);
  }
}

interface Repository {
  readonly owner: string;
  readonly name: string;
}

interface InstallationId {
  readonly installationId: string;
  readonly repository?: Repository;
}

interface InstallationRepository {
  readonly installationId?: undefined;
  readonly repository: Repository;
}

export type Installation = InstallationId | InstallationRepository;

export interface GitHubIdentity {
  readonly appId: string;
  readonly appSlug: string;
  readonly botName: string;
  readonly botEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly privateKeyRef: string;
  readonly signingKeyRef: string;
  readonly installation: Installation;
  readonly apiBaseUrl: URL;
}

export function parseGitHubId(value: unknown, label: string): string {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
    throw new GitHubIdentityError(`${label} must be a positive integer.`);
  return id;
}

function parseRepository(value: unknown): Repository | undefined {
  if (value === undefined) return undefined;
  const match = typeof value === 'string' && /^([\w-]+)\/([\w.-]+)$/.exec(value);
  const [, owner, name] = match || [];
  if (!owner || !name || name === '.' || name === '..')
    throw new GitHubIdentityError('github.repository must be owner/repository.');
  return { owner, name };
}

export function parseGitHubIdentity(value: unknown): GitHubIdentity {
  if (!isRecord(value)) throw new GitHubIdentityError('GitHub identity configuration must be a JSON object.');
  const text = (key: string): string => {
    const field = value[key];
    if (typeof field !== 'string' || !field.trim() || [...field].some((char) => char < ' ' || char === '\x7f')) {
      throw new GitHubIdentityError(`github.${key} must be a non-empty string without control characters.`);
    }
    return field;
  };
  const appId = parseGitHubId(value.appId, 'github.appId');
  const botUserId = parseGitHubId(value.botUserId, 'github.botUserId');
  const slug = text('appSlug');
  if (!/^[a-z0-9-]+$/.test(slug))
    throw new GitHubIdentityError('github.appSlug must contain only lowercase letters, digits and hyphens.');
  const repository = parseRepository(value.repository);
  const installationId =
    value.installationId === undefined ? undefined : parseGitHubId(value.installationId, 'github.installationId');
  let installation: Installation;
  if (installationId !== undefined) installation = { installationId, repository };
  else if (repository) installation = { repository };
  else throw new GitHubIdentityError('Set github.installationId or github.repository.');
  const apiBaseUrl = URL.parse(value.apiBaseUrl === undefined ? 'https://api.github.com' : text('apiBaseUrl'));
  const loopback =
    apiBaseUrl &&
    (apiBaseUrl.hostname === 'localhost' ||
      apiBaseUrl.hostname === '[::1]' ||
      (apiBaseUrl.hostname.startsWith('127.') && isIP(apiBaseUrl.hostname) === 4));
  if (
    !apiBaseUrl ||
    (apiBaseUrl.protocol !== 'https:' && !(apiBaseUrl.protocol === 'http:' && loopback)) ||
    apiBaseUrl.username ||
    apiBaseUrl.password ||
    apiBaseUrl.search ||
    apiBaseUrl.hash
  ) {
    throw new GitHubIdentityError(
      'github.apiBaseUrl must use HTTPS, or HTTP on loopback, without credentials, a query, or a fragment.',
    );
  }
  apiBaseUrl.pathname = `${apiBaseUrl.pathname.replace(/\/+$/, '')}/`;
  return {
    appId,
    appSlug: slug,
    botName: `${slug}[bot]`,
    botEmail: `${botUserId}+${slug}[bot]@users.noreply.github.com`,
    committerName: text('committerName'),
    committerEmail: text('committerEmail'),
    privateKeyRef: text('privateKeyRef'),
    signingKeyRef: text('signingKeyRef'),
    installation,
    apiBaseUrl,
  };
}

export function parseIdentityPath(data: unknown): string {
  if (isRecord(data) && data.version === 1 && typeof data.path === 'string' && isAbsolute(data.path)) return data.path;
  throw new GitHubIdentityError(
    'The saved GitHub identity path is invalid. Restart with --github-identity to replace it.',
  );
}

export async function readIdentityFile(path: string, signal: AbortSignal): Promise<unknown> {
  let source: string;
  try {
    source = await readFile(path, { encoding: 'utf8', signal });
  } catch {
    throw new GitHubIdentityError(
      'Could not read the GitHub identity file. Check that the file exists and is readable.',
    );
  }
  try {
    return JSON.parse(source);
  } catch {
    throw new GitHubIdentityError('The GitHub identity file must contain valid JSON.');
  }
}

export function identityCacheKey(identity: GitHubIdentity, cwd: string): string {
  const paths = [identity.privateKeyRef, identity.signingKeyRef]
    .filter((reference) => reference.startsWith('file:'))
    .map((reference) => resolve(cwd, reference.slice('file:'.length)));
  return JSON.stringify([identity, paths]);
}

export async function resolveIdentitySecret(
  events: SecretEventBus,
  name: string,
  reference: string,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  const requested = requestSecret(events, reference);
  let value: string | undefined;
  if (requested.claimed) {
    try {
      value = await requested.value;
    } catch {
      throw new GitHubIdentityError(`The secret provider could not resolve ${name}.`);
    }
  } else if (/^\$[A-Za-z_][A-Za-z_0-9]*$/.test(reference)) {
    value = env[reference.slice(1)];
  } else if (reference.startsWith('file:') && reference.length > 'file:'.length) {
    try {
      value = await readFile(resolve(cwd, reference.slice('file:'.length)), 'utf8');
    } catch {
      throw new GitHubIdentityError(`Could not read the file for ${name}.`);
    }
  } else {
    throw new GitHubIdentityError(
      `No secret provider claimed the GitHub ${name} reference. Use a configured provider, $NAME, or file:<path>.`,
    );
  }
  if (!value?.trim()) throw new GitHubIdentityError(`The GitHub ${name} is empty or not set.`);
  emitSecretMask(events, name, value);
  return value;
}
