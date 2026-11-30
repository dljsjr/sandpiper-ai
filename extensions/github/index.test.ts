import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  buildSessionProjection,
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isSandpiperSecretMask,
  isSandpiperSecretRequest,
  SANDPIPER_SECRET_MASK_CHANNEL,
  SANDPIPER_SECRET_REQUEST_CHANNEL,
} from '../../packages/core/src/secret-channel.js';
import { createGitHubExtension } from './index.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, rmSync: vi.fn(fs.rmSync), writeFileSync: vi.fn(fs.writeFileSync) };
});

const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = appKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const signingKey = 'test signing key\n';
const settings = {
  appId: 123,
  botUserId: 42,
  appSlug: 'test-app',
  privateKeyRef: 'op://test/app/key',
  committerName: 'Test Maintainer',
  committerEmail: 'test@example.invalid',
  signingKeyRef: 'op://test/ssh/key',
  repository: 'owner/repo',
};
const botEmail = '42+test-app[bot]@users.noreply.github.com';

type LifecycleHandler = (event: { reason: string }, ctx: ExtensionContext) => void | Promise<void>;

let root: string;
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sandpiper-github-test-'));
  vi.stubEnv('PI_OFFLINE', undefined);
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
  for (const name of [
    'JJ_USER',
    'JJ_EMAIL',
    'GIT_AUTHOR_EMAIL',
    'GIT_AUTHOR_NAME',
    'GIT_COMMITTER_EMAIL',
    'GIT_COMMITTER_NAME',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'SANDPIPER_ONEPASSWORD_EXPORTS',
    'SANDPIPER_GITHUB_EXPORTS',
    'SANDPIPER_GITHUB_ORIGINALS',
  ]) {
    vi.stubEnv(name, undefined);
  }
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
[ "$*" = 'auth git-credential get' ] || exit 1
while read -r line && [ -n "$line" ]; do :; done
printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  const jjConfig = join(root, 'user.toml');
  writeFileSync(jjConfig, '[user]\nname = "Developer"\nemail = "developer@example.invalid"\n');
  vi.stubEnv('JJ_CONFIG', jjConfig);
});

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function fakeGitHubApi(tokenLifetime = 60 * 60_000) {
  const calls: Array<{ path: string | undefined; method: string | undefined; jwt: string; body: string }> = [];
  let expiresAt = 0;
  let tokenCount = 0;
  const apiBaseUrl = await listen(
    createServer(async (request, response) => {
      const jwt = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
      calls.push({ path: request.url, method: request.method, jwt, body: await requestBody(request) });
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/repos/owner/repo/installation' && request.method === 'GET') {
        response.end(JSON.stringify({ id: 901 }));
      } else if (request.url === '/app/installations/901/access_tokens' && request.method === 'POST') {
        expiresAt = Date.now() + tokenLifetime;
        response
          .writeHead(201)
          .end(JSON.stringify({ token: `ghs_fixture_${++tokenCount}`, expires_at: new Date(expiresAt) }));
      } else {
        response.writeHead(404).end('{}');
      }
    }),
  );
  return { apiBaseUrl, calls, getExpiresAt: () => expiresAt };
}

function session({
  github,
  flag,
  entries = [],
  diagnostic,
  provideSecrets = true,
}: {
  readonly github?: unknown;
  readonly flag?: string;
  readonly entries?: SessionEntry[];
  readonly diagnostic?: boolean;
  readonly provideSecrets?: boolean;
} = {}) {
  const events = createEventBus();
  const masks: Array<{ name: string; value: string }> = [];
  const requests: string[] = [];
  events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, (payload) => {
    if (!isSandpiperSecretRequest(payload)) throw new Error('Invalid secret request');
    requests.push(payload.reference);
    if (provideSecrets) {
      payload.claim();
      queueMicrotask(() => payload.resolve(payload.reference === settings.privateKeyRef ? privateKey : signingKey));
    }
  });
  events.on(SANDPIPER_SECRET_MASK_CHANNEL, (payload) => {
    if (!isSandpiperSecretMask(payload)) throw new Error('Invalid mask');
    masks.push(payload);
  });
  const registerFlag = vi.fn();
  const getSettings = vi.fn(() => ({ github }));
  const handlers = new Map<string, LifecycleHandler>();
  const pi = {
    events,
    getFlag: () => flag,
    getSettings,
    on: (event: string, handler: LifecycleHandler) => handlers.set(event, handler),
    registerFlag,
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: 'custom', customType, data, id: 'test-entry', parentId: null, timestamp: '2026-11-29' });
    },
  };
  const notify = vi.fn();
  const ctx = {
    cwd: root,
    sessionManager: {
      getBranch: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getSessionId: () => 'fixture-session',
      buildSessionProjection: () => buildSessionProjection(entries),
    },
    hasUI: true,
    ui: { notify },
  } as unknown as ExtensionContext;
  createGitHubExtension({ diagnostic })(pi as unknown as ExtensionAPI);
  const start = (reason = 'startup') => handlers.get('session_start')?.({ reason }, ctx);
  const stop = () => handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx);
  cleanups.push(stop);
  const boundary = (event: string) => handlers.get(event)?.({ reason: 'test' }, ctx);
  return { start, stop, boundary, entries, getSettings, masks, requests, registerFlag, notify };
}

function configDirectory(): string {
  const config = process.env.GIT_CONFIG_GLOBAL;
  if (!config) throw new Error('No generated Git configuration');
  return dirname(config);
}

function signingKeyPath(): string {
  return join(configDirectory(), 'signing-key');
}

function git(args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: join(root, 'xdg'),
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GH_TOKEN: process.env.GH_TOKEN,
    },
    input,
    encoding: 'utf8',
  });
}

function assertJWT(jwt: string) {
  const [header, claims, signature] = jwt.split('.');
  if (!header || !claims || !signature) throw new Error('Expected a signed JWT');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
    iss: '123',
    iat: expect.any(Number),
    exp: expect.any(Number),
  });
  expect(
    verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), appKey.publicKey, Buffer.from(signature, 'base64url')),
  ).toBe(true);
}

describe('GitHub identity extension', () => {
  it('claims keys through the bus, resolves the repository installation and configures Git and jj until shutdown', async () => {
    const api = await fakeGitHubApi();
    const userConfig = process.env.JJ_CONFIG;
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();

    expect(current.requests).toEqual([settings.privateKeyRef, settings.signingKeyRef]);
    expect(api.calls.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/repos/owner/repo/installation'],
      ['POST', '/app/installations/901/access_tokens'],
    ]);
    expect(api.calls.map(({ body }) => body && JSON.parse(body))).toEqual(['', { repositories: ['repo'] }]);
    for (const call of api.calls) assertJWT(call.jwt);
    expect(current.masks.map(({ value }) => value)).toEqual(
      expect.arrayContaining([privateKey, signingKey, ...api.calls.map(({ jwt }) => jwt), 'ghs_fixture_1']),
    );
    expect(process.env.GH_TOKEN).toBe('ghs_fixture_1');
    expect(process.env.GITHUB_TOKEN).toBe('ghs_fixture_1');
    const directory = configDirectory();
    expect(directory).toMatch(new RegExp(`/sandpiper-github-${process.pid}-[a-zA-Z0-9]+$`));
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(readdirSync(directory).sort()).toEqual(['gitconfig', 'identity.gitconfig', 'jj.toml', 'signing-key']);
    const keyPath = signingKeyPath();
    expect(readFileSync(keyPath, 'utf8')).toBe(signingKey);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(directory, 'identity.gitconfig'), 'utf8')).toBe(
      `[author]\nname = "test-app[bot]"\nemail = "${botEmail}"\n\n[committer]\nname = "Test Maintainer"\nemail = "test@example.invalid"\n\n[gpg]\nformat = ssh\n\n[gpg "ssh"]\nprogram = ssh-keygen\n\n[user]\nsigningKey = ${JSON.stringify(keyPath)}\n\n[commit]\ngpgSign = true\n`,
    );
    const overlay = join(directory, 'jj.toml');
    expect(process.env.JJ_CONFIG).toBe(`${userConfig}${delimiter}${overlay}`);
    expect(readFileSync(overlay, 'utf8')).toBe(`[user]
name = "test-app[bot]"
email = "${botEmail}"

[signing]
backend = "ssh"
key = ${JSON.stringify(keyPath)}
behavior = "drop"

[signing.backends.ssh]
program = "ssh-keygen"

[revsets]
git-sign-on-push = ${JSON.stringify(`author_email(exact:"${botEmail}") & ~signed()`)}

[[--scope]]
--when.commands = ["git push"]

[--scope.user]
name = "Test Maintainer"
email = "test@example.invalid"
`);
    expect(readFileSync(join(directory, 'gitconfig'), 'utf8')).not.toContain('ghs_fixture_1');

    await current.stop();
    expect(existsSync(directory)).toBe(false);
    expect(process.env.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(process.env.JJ_CONFIG).toBe(userConfig);
    expect(process.env.GH_TOKEN).toBeUndefined();
  });

  it('includes global configs in Git order, overrides GitHub transport and helpers, and scopes identity by remote', async () => {
    const api = await fakeGitHubApi();
    const xdg = join(root, 'xdg', 'git');
    mkdirSync(xdg, { recursive: true });
    writeFileSync(join(xdg, 'config'), '[user]\nname = XDG user\nemail = developer@example.invalid\n');
    writeFileSync(
      join(root, '.gitconfig'),
      `[user]
name = Home user
[credential]
helper = !printf 'username=old-user\\\\npassword=old-password\\\\n'
[url "git@github.com:"]
insteadOf = https://github.com/
`,
    );
    git(['init', '--quiet']);
    expect(git(['config', 'user.name']).trim()).toBe('Home user');
    const credential = 'protocol=https\nhost=github.com\n\n';
    expect(git(['credential', 'fill'], credential)).toContain('password=old-password');
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    const config = join(configDirectory(), 'gitconfig');
    expect(git(['config', '--file', config, '--get-all', 'include.path']).trim().split('\n')).toEqual([
      join(xdg, 'config'),
      join(root, '.gitconfig'),
    ]);
    const source = readFileSync(config, 'utf8');
    for (const char of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') {
      const url = `https://github.com/${char}`;
      expect(source).toContain(`[url "${url}"]\ninsteadOf = ${url}\n`);
    }
    expect(git(['credential', 'fill'], credential)).toContain('username=x-access-token\npassword=ghs_fixture_1');
    git(['remote', 'add', 'origin', 'git@gitlab.com:owner/repo.git']);
    expect(git(['remote', 'get-url', 'origin']).trim()).toBe('git@gitlab.com:owner/repo.git');
    expect(git(['var', 'GIT_AUTHOR_IDENT'])).toMatch(/^Home user <developer@example.invalid> /);
    expect(git(['var', 'GIT_COMMITTER_IDENT'])).toMatch(/^Home user <developer@example.invalid> /);
    for (const url of [
      'https://github.com/Owner/repo.git',
      'git@github.com:Owner/repo.git',
      'ssh://git@github.com/Owner/repo.git',
    ]) {
      git(['remote', 'set-url', 'origin', url]);
      expect(git(['remote', 'get-url', 'origin']).trim()).toBe('https://github.com/Owner/repo.git');
      expect(git(['var', 'GIT_AUTHOR_IDENT'])).toContain(`test-app[bot] <${botEmail}>`);
      expect(git(['var', 'GIT_COMMITTER_IDENT'])).toContain('Test Maintainer <test@example.invalid>');
      expect(git(['config', 'commit.gpgSign']).trim()).toBe('true');
    }
  });

  it.each([
    [
      'git@github.com:Owner/repo.git',
      'ssh://git@ssh.github.com:443/Owner/repo.git',
      'ssh://git@ssh.github.com:443/Owner/repo.git',
    ],
    [
      'ssh://git@github.com/Owner/repo.git',
      'ssh://git@ssh.github.com:443/Owner/repo.git',
      'ssh://git@ssh.github.com:443/Owner/repo.git',
    ],
    ['https://github.com/Owner/repo.git', 'git@github.com:Owner/repo.git', 'git@github.com:Owner/repo.git'],
  ])('rewrites both fetch and push for %s over competing user Git config', async (url, oldFetch, oldPush) => {
    const api = await fakeGitHubApi();
    writeFileSync(
      join(root, '.gitconfig'),
      `[url "ssh://git@ssh.github.com:443/"]
insteadOf = git@github.com:
insteadOf = ssh://git@github.com/
[url "git@github.com:"]
insteadOf = https://github.com/
pushInsteadOf = https://github.com/
`,
    );
    git(['init', '--quiet']);
    git(['remote', 'add', 'origin', url]);
    expect(git(['remote', 'get-url', 'origin']).trim()).toBe(oldFetch);
    expect(git(['remote', 'get-url', '--push', 'origin']).trim()).toBe(oldPush);
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    expect(git(['remote', 'get-url', 'origin']).trim()).toBe('https://github.com/Owner/repo.git');
    expect(git(['remote', 'get-url', '--push', 'origin']).trim()).toBe('https://github.com/Owner/repo.git');
  });

  it('runs Git fixture commands without inheriting outer repository selectors', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    vi.stubEnv('GIT_DIR', outside);
    vi.stubEnv('GIT_WORK_TREE', outside);
    git(['init', '--quiet']);
    git(['remote', 'add', 'origin', 'git@github.com:owner/repo.git']);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(root, '.git', 'HEAD'))).toBe(true);
  });

  it('uses unclaimed $NAME and file: references, and lets a flag replace settings and persist on resume', async () => {
    const api = await fakeGitHubApi();
    const sshFile = join(root, 'ssh');
    const flag = join(root, 'identity.json');
    writeFileSync(sshFile, signingKey);
    vi.stubEnv('TEST_GITHUB_APP_KEY', privateKey);
    const { repository: _repository, ...flagSettings } = settings;
    writeFileSync(
      flag,
      JSON.stringify({
        ...flagSettings,
        appSlug: 'file-app',
        installationId: 901,
        privateKeyRef: '$TEST_GITHUB_APP_KEY',
        signingKeyRef: 'file:ssh',
        apiBaseUrl: api.apiBaseUrl,
      }),
    );
    const first = session({
      github: { ...settings, bogusRequiredField: true },
      flag: 'identity.json',
      provideSecrets: false,
    });
    await first.start();
    expect(readFileSync(join(configDirectory(), 'identity.gitconfig'), 'utf8')).toContain('file-app[bot]');
    expect(first.requests).toEqual(['$TEST_GITHUB_APP_KEY', 'file:ssh']);
    expect(first.masks.map(({ value }) => value)).toEqual(expect.arrayContaining([privateKey, signingKey]));
    expect(api.calls.map(({ path, body }) => [path, body ? JSON.parse(body) : undefined])).toEqual([
      ['/app/installations/901/access_tokens', {}],
    ]);
    expect(first.entries).toHaveLength(1);
    expect(JSON.stringify(first.entries)).toContain(flag);
    expect(JSON.stringify(first.entries)).not.toContain('privateKeyRef');
    const firstKey = signingKeyPath();
    await first.stop();

    const resumed = session({ entries: first.entries, provideSecrets: false });
    await resumed.start('resume');
    expect(readFileSync(join(configDirectory(), 'identity.gitconfig'), 'utf8')).toContain('file-app[bot]');
    expect(process.env.GH_TOKEN).toBe('ghs_fixture_1');
    expect(signingKeyPath()).not.toBe(firstKey);
    expect(resumed.requests).toEqual([]);
    expect(api.calls).toHaveLength(1);
    expect(resumed.masks.map(({ value }) => value)).toEqual(
      expect.arrayContaining([privateKey, signingKey, 'ghs_fixture_1']),
    );
  });

  it('keeps one refresh and masks the replacement token 5 minutes before expiry across reload', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const api = await fakeGitHubApi();
    const config = { ...settings, installationId: 901, apiBaseUrl: api.apiBaseUrl };
    const first = session({ github: config });
    await first.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await first.stop();
    const current = session({ github: config });
    await current.start('reload');
    const original = { ...process.env };
    await vi.advanceTimersByTimeAsync(api.getExpiresAt() - Date.now() - 300_001);
    expect(api.calls).toHaveLength(1);
    expect(process.env.GH_TOKEN).toBe('ghs_fixture_1');
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(process.env.GH_TOKEN).toBe('ghs_fixture_2'));
    expect({ ...process.env }).toEqual({ ...original, GH_TOKEN: 'ghs_fixture_2', GITHUB_TOKEN: 'ghs_fixture_2' });
    expect(current.masks.map(({ value }) => value)).toContain('ghs_fixture_2');
    expect(current.requests).toHaveLength(0);
    await current.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(api.calls).toHaveLength(2);
  });

  it('warns on refresh failure, retries in a minute and restores the environment at expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () =>
        Response.json({ token: 'ghs_fixture_expiring', expires_at: new Date(Date.now() + 90_000) }),
      )
      .mockRejectedValue(new Error('refresh-SECRET-SENTINEL'));
    vi.stubEnv('GH_TOKEN', 'ambient-token');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
    const before = { ...process.env };
    const current = session({ github: { ...settings, installationId: 901 } });
    await current.start();
    const key = signingKeyPath();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(current.notify).toHaveBeenCalledExactlyOnceWith(
      'Could not refresh the GitHub App token. Sandpiper will retry in one minute.',
      'warning',
    );
    expect(process.env.GH_TOKEN).toBe('ghs_fixture_expiring');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(process.env.GH_TOKEN).toBe('ghs_fixture_expiring');

    await vi.advanceTimersByTimeAsync(29_000);
    expect(current.notify.mock.calls.filter(([, level]) => level === 'error')).toEqual([
      [
        'GitHub identity "test-app" stopped: The GitHub App token expired. Git and gh will use their normal credentials.',
        'error',
      ],
    ]);
    expect({ ...process.env }).toEqual(before);
    expect(existsSync(key)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await current.boundary('before_agent_start');
    await current.boundary('tool_call');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(current.notify).toHaveBeenCalledTimes(3);
  });

  it('keeps cleanup ownership if deleting the key fails at expiry, then retries at shutdown', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () =>
        Response.json({ token: 'ghs_fixture_expiring', expires_at: new Date(Date.now() + 500) }),
      );
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('Exit intercepted');
    });
    vi.stubEnv('GH_TOKEN', 'ambient-token');
    const listeners = process.listenerCount('exit');
    const current = session({ github: { ...settings, installationId: 902 } });
    await current.start();
    const key = signingKeyPath();
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw new Error(`ENOTEMPTY: KEY-DELETE-SECRET-SENTINEL ${key}`);
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(process.env.GH_TOKEN).toBe('ambient-token');
    expect(current.notify).toHaveBeenCalledExactlyOnceWith(
      'GitHub identity "test-app" stopped: The GitHub App token expired. Git and gh will use their normal credentials. Could not remove the temporary GitHub signing key.',
      'error',
    );
    expect(existsSync(key)).toBe(true);
    expect(process.listenerCount('exit')).toBe(listeners + 1);
    await current.boundary('tool_call');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();

    await current.stop();
    expect(existsSync(key)).toBe(false);
    expect(process.listenerCount('exit')).toBe(listeners);
    expect(current.notify).toHaveBeenCalledTimes(1);
  });

  it('includes only the explicit Git config and records only the original config paths for children', async () => {
    const api = await fakeGitHubApi();
    const gitConfig = join(root, 'user "global".gitconfig');
    writeFileSync(gitConfig, '[user]\nname = Explicit user\n');
    writeFileSync(join(root, '.gitconfig'), '[core]\neditor = not-inherited\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    vi.stubEnv('GH_TOKEN', 'ambient-token');
    vi.stubEnv('GITHUB_TOKEN', 'other-ambient-token');
    vi.stubEnv('SANDPIPER_GITHUB_EXPORTS', 'existing-exports');
    vi.stubEnv('SANDPIPER_GITHUB_ORIGINALS', 'existing-originals');
    const before = { ...process.env };
    const parent = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await parent.start();
    const directory = configDirectory();
    expect(git(['config', '--file', join(directory, 'gitconfig'), '--get-all', 'include.path']).trim()).toBe(gitConfig);
    expect(git(['config', 'user.name']).trim()).toBe('Explicit user');
    expect(process.env.SANDPIPER_GITHUB_EXPORTS?.split(',').sort()).toEqual([
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GIT_CONFIG_GLOBAL',
      'JJ_CONFIG',
    ]);
    expect(JSON.parse(process.env.SANDPIPER_GITHUB_ORIGINALS ?? '{}')).toEqual({
      GIT_CONFIG_GLOBAL: gitConfig,
      JJ_CONFIG: before.JJ_CONFIG,
    });
    await parent.stop();
    expect({ ...process.env }).toEqual(before);
    expect(existsSync(directory)).toBe(false);
  });

  it('puts the overlay before the first directory in an explicit JJ_CONFIG list', async () => {
    const api = await fakeGitHubApi();
    const userConfig = join(root, 'user.toml');
    const conf = join(root, 'conf.d');
    const later = join(root, 'later.toml');
    mkdirSync(conf);
    writeFileSync(later, '[ui]\ncolor = "never"\n');
    const explicit = [userConfig, conf, later].join(delimiter);
    vi.stubEnv('JJ_CONFIG', explicit);
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    expect(process.env.JJ_CONFIG).toBe([userConfig, join(configDirectory(), 'jj.toml'), conf, later].join(delimiter));
    await current.stop();
    expect(process.env.JJ_CONFIG).toBe(explicit);
  });

  it.each([
    ['PATH', '', 'gh on PATH'],
    ['JJ_USER', '', 'Unset JJ_USER or JJ_EMAIL'],
    ['JJ_EMAIL', 'ambient@example.invalid', 'Unset JJ_USER or JJ_EMAIL'],
    ['GIT_AUTHOR_EMAIL', 'AMBIENT-EMAIL-SENTINEL', 'Unset GIT_AUTHOR_EMAIL'],
    ['GIT_AUTHOR_NAME', 'AMBIENT-NAME-SENTINEL', 'Unset GIT_AUTHOR_NAME'],
    ['GIT_COMMITTER_EMAIL', '', 'Unset GIT_COMMITTER_EMAIL'],
    ['GIT_COMMITTER_NAME', 'AMBIENT-NAME-SENTINEL', 'Unset GIT_COMMITTER_NAME'],
  ])('reports one sanitized fallback error when %s prevents activation', async (name, value, message) => {
    vi.stubEnv(name, value);
    const before = { ...process.env };
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network denied'));
    const current = session({ github: { ...settings, installationId: 901 } });
    await current.start();
    await current.boundary('tool_call');
    expect(current.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message), 'error');
    expect(current.notify.mock.calls[0]?.[0]).not.toContain('SENTINEL');
    expect(current.requests).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect({ ...process.env }).toEqual(before);
    expect(readdirSync(root).filter((entry) => entry.startsWith('sandpiper-github-'))).toEqual([]);
  });

  it('restores the environment when jj cannot discover its user config paths', async () => {
    const api = await fakeGitHubApi();
    const bin = join(root, 'bin');
    writeFileSync(join(bin, 'jj'), '#!/bin/sh\nprintf "%s\\n" JJ-DISCOVERY-SECRET-SENTINEL >&2\nexit 1\n', {
      mode: 0o700,
    });
    vi.stubEnv('PATH', bin);
    vi.stubEnv('JJ_CONFIG', undefined);
    const before = { ...process.env };
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    await current.boundary('tool_call');
    expect(current.notify).toHaveBeenCalledExactlyOnceWith(
      'GitHub identity "test-app" could not start: Could not read the jj user configuration paths. Make sure jj is available. Git and gh will use their normal credentials.',
      'error',
    );
    expect({ ...process.env }).toEqual(before);
    expect(readdirSync(root).filter((entry) => entry.startsWith('sandpiper-github-'))).toEqual([]);
  });

  it('removes a partially written directory and leaves the original environment on fallback', async () => {
    const api = await fakeGitHubApi();
    const before = { ...process.env };
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error('WRITE-FAILURE-SECRET-SENTINEL');
    });
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    await current.boundary('tool_call');
    expect(current.notify).toHaveBeenCalledExactlyOnceWith(
      'GitHub identity "test-app" could not start: Could not prepare the Git and jj configuration. Git and gh will use their normal credentials.',
      'error',
    );
    expect({ ...process.env }).toEqual(before);
    expect(readdirSync(root).filter((entry) => entry.startsWith('sandpiper-github-'))).toEqual([]);
  });

  it('does not read diagnostic configuration or change the environment, but registers the flag', async () => {
    const before = { ...process.env };
    const current = session({ github: settings, flag: 'nonexistent.json', diagnostic: true });
    await current.start();
    expect(current.registerFlag).toHaveBeenCalledWith('github-identity', expect.objectContaining({ type: 'string' }));
    expect(current.getSettings).not.toHaveBeenCalled();
    expect(current.requests).toEqual([]);
    expect(current.entries).toEqual([]);
    expect({ ...process.env }).toEqual(before);
  });

  it.each(['before_agent_start', 'input', 'tool_call'])(
    'reports a failed early %s gate once and retries only at a later session start',
    async (boundary) => {
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('Exit intercepted');
      });
      vi.stubEnv('GH_TOKEN', 'ambient-token');
      const flag = join(root, 'broken.json');
      writeFileSync(flag, 'broken-SECRET-SENTINEL');
      const current = session({ flag });
      await current.boundary(boundary);
      expect(current.notify).toHaveBeenCalledExactlyOnceWith(
        'GitHub identity could not start: The GitHub identity file must contain valid JSON. Git and gh will use their normal credentials.',
        'error',
      );
      expect(current.entries).toHaveLength(1);
      expect(process.env.GH_TOKEN).toBe('ambient-token');
      expect(exit).not.toHaveBeenCalled();

      const api = await fakeGitHubApi();
      writeFileSync(flag, JSON.stringify({ ...settings, installationId: 901, apiBaseUrl: api.apiBaseUrl }));
      await current.start();
      await current.boundary('before_agent_start');
      await current.boundary('session_tree');
      await current.boundary('tool_call');
      expect(current.notify).toHaveBeenCalledTimes(1);
      expect(current.requests).toEqual([]);
      expect(api.calls).toEqual([]);

      await current.start('reload');
      expect(api.calls).toHaveLength(1);
      expect(process.env.GH_TOKEN).toBe('ghs_fixture_1');
      expect(current.notify).toHaveBeenCalledTimes(1);
    },
  );

  it('does not serialize a 1Password value into the originals manifest', async () => {
    const api = await fakeGitHubApi();
    vi.stubEnv('SANDPIPER_ONEPASSWORD_EXPORTS', 'JJ_CONFIG,GIT_CONFIG_GLOBAL');
    vi.stubEnv('JJ_CONFIG', '/sensitive-jj-path');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/sensitive-git-path');
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    expect(JSON.parse(process.env.SANDPIPER_GITHUB_ORIGINALS ?? '{}')).toEqual({});
    expect(process.env.SANDPIPER_GITHUB_ORIGINALS).not.toContain('sensitive');
  });

  it('reclaims an exited process directory but keeps a live process directory', async () => {
    const api = await fakeGitHubApi();
    const { pid, status } = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { cwd: root, env: { HOME: root } });
    expect(status).toBe(0);
    const dead = mkdtempSync(join(root, `sandpiper-github-${pid}-`));
    const live = mkdtempSync(join(root, `sandpiper-github-${process.pid}-`));
    writeFileSync(join(dead, 'signing-key'), signingKey, { mode: 0o600 });
    const current = session({ github: { ...settings, apiBaseUrl: api.apiBaseUrl } });
    await current.start();
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it.each(['example.invalid', '127.example.invalid'])(
    'rejects a plaintext API on %s before resolving secrets',
    async (host) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network denied'));
      cleanups.push(() => {
        fetch.mockRestore();
      });
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('Exit intercepted');
      });
      const current = session({ github: { ...settings, apiBaseUrl: `http://${host}` } });
      await current.start();
      expect(current.requests).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      expect(current.notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('github.apiBaseUrl must use HTTPS'),
        'error',
      );
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it('does nothing when there is no configuration or inherited identity', async () => {
    vi.stubEnv('GH_TOKEN', 'existing-shell-token');
    const before = { ...process.env };
    const current = session();
    await current.start();
    expect(current.requests).toEqual([]);
    expect(current.entries).toEqual([]);
    expect({ ...process.env }).toEqual(before);
  });
});
