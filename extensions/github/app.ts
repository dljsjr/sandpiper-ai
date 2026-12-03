import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import type { Host } from '../../packages/core/src/host.js';
import { emitSecretMask, type SecretEventBus } from '../../packages/core/src/secret-channel.js';
import { isRecord } from '../../packages/core/src/utils.js';
import { type GitHubIdentity, GitHubIdentityError, parseGitHubId } from './identity.js';

interface InstallationToken {
  readonly installationId: string;
  readonly value: string;
  readonly expiresAt: number;
}

export function parseAppKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new GitHubIdentityError('The GitHub App private key could not be read.');
  }
  if (key.asymmetricKeyType !== 'rsa') throw new GitHubIdentityError('The GitHub App private key must be an RSA key.');
  return key;
}

function appJwt(appId: string, privateKey: KeyObject, time: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(time / 1_000);
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: appId, iat: now - 60, exp: now + 9 * 60 })}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
}

export async function exchangeInstallationToken(
  identity: GitHubIdentity,
  privateKey: KeyObject,
  events: SecretEventBus,
  signal: AbortSignal,
  host: Pick<Host, 'fetch' | 'now'>,
  previous?: InstallationToken,
): Promise<InstallationToken> {
  const jwt = appJwt(identity.appId, privateKey, host.now());
  emitSecretMask(events, 'GITHUB_APP_JWT', jwt);
  const request = async (path: string, body?: object): Promise<unknown> => {
    let response: Response;
    try {
      response = await host.fetch(new URL(path, identity.apiBaseUrl), {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
    } catch {
      throw new GitHubIdentityError('Could not reach the GitHub App API.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitHubIdentityError(
        `The GitHub App API returned HTTP ${response.status}. Check the App and installation settings.`,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new GitHubIdentityError('The GitHub App API returned invalid JSON.');
    }
  };
  const { installation } = identity;
  const getInstallationId = async () => {
    if (previous) return previous.installationId;
    if (installation.installationId !== undefined) return installation.installationId;
    const { owner, name } = installation.repository;
    const result = await request(`repos/${owner}/${name}/installation`);
    return parseGitHubId(isRecord(result) ? result.id : undefined, 'GitHub installation ID');
  };
  const installationId = await getInstallationId();
  const { repository } = installation;
  const result = await request(
    `app/installations/${installationId}/access_tokens`,
    repository ? { repositories: [repository.name] } : {},
  );
  if (!isRecord(result) || typeof result.token !== 'string' || !/^[!-~]+$/.test(result.token)) {
    throw new GitHubIdentityError('The GitHub App API did not return a valid installation token.');
  }
  emitSecretMask(events, 'GH_TOKEN', result.token);
  const expiresAt = typeof result.expires_at === 'string' ? Date.parse(result.expires_at) : Number.NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= host.now()) {
    throw new GitHubIdentityError('The GitHub App API returned an invalid installation token expiry.');
  }
  return { installationId, value: result.token, expiresAt };
}
