import { generateKeyPairSync, verify } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { Type } from 'typebox';
import { afterEach, expect, it, vi } from 'vitest';
import { createModelScript, type Sandbox } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import {
  isSandpiperSecretMask,
  isSandpiperSecretRequest,
  SANDPIPER_SECRET_MASK_CHANNEL,
  SANDPIPER_SECRET_REQUEST_CHANNEL,
  type SandpiperSecretMask,
} from '../../packages/core/src/secret-channel.js';
import { createGitHubExtension } from './index.js';
import { createGitHubVersionControl } from './vcs.js';

const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = appKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const signingKey = 'test signing key\n';
const apiBaseUrl = 'https://api.fixture.test/';
const lookupUrl = `${apiBaseUrl}repos/owner/repo/installation`;
const tokenUrl = `${apiBaseUrl}app/installations/901/access_tokens`;
const settings = {
  appId: 123,
  botUserId: 42,
  appSlug: 'test-app',
  privateKeyRef: 'op://test/app/key',
  committerName: 'Test Maintainer',
  committerEmail: 'test@example.invalid',
  signingKeyRef: 'op://test/ssh/key',
  repository: 'owner/repo',
  apiBaseUrl,
};
const botEmail = '42+test-app[bot]@users.noreply.github.com';

function fixture(
  box: Sandbox,
  env: NodeJS.ProcessEnv = {},
  versionControlOptions?: Parameters<typeof createGitHubVersionControl>[1],
) {
  const gh = box.write('bin/gh', '#!/bin/sh\nexit 1\n');
  const jj = box.write('user.toml', '[user]\nname = "Developer"\nemail = "developer@example.invalid"\n');
  chmodSync(gh, 0o700);
  const fake = createTestHost({
    tmpDir: box.root,
    homeDir: box.root,
    uid: statSync(box.root).uid,
    pid: 123,
    alivePids: [345],
    env: { PATH: dirname(gh), JJ_CONFIG: jj, ...env },
  });
  const host = { ...fake.host, now: () => Date.now() };
  const { reporter, outcomes } = createTestReporter();
  const requests: string[] = [];
  const masks: SandpiperSecretMask[] = [];
  let count = 0;
  let expiresAt = 0;
  fake.route(lookupUrl, () => Response.json({ id: 901 }));
  fake.route(tokenUrl, () => token(60 * 60_000));

  function token(lifetime: number, value?: string): Response {
    expiresAt = host.now() + lifetime;
    return Response.json(
      { token: value ?? `ghs_fixture_${++count}`, expires_at: new Date(expiresAt).toISOString() },
      { status: 201 },
    );
  }
  async function start(
    options: {
      github?: unknown;
      flag?: string;
      session?: 'new-file' | { open: string };
      diagnostic?: boolean;
      provideSecrets?: boolean;
      model?: ReturnType<typeof createModelScript>;
    } = { github: settings },
  ) {
    const { github, flag, session, diagnostic, provideSecrets = true, model = createModelScript() } = options;
    const settings = { github, retry: { enabled: false } };
    return testSession(box, model, {
      mode: 'tui',
      settings,
      flags: flag === undefined ? undefined : { 'github-identity': flag },
      session,
      tools: ['inspect'],
      extensions: [
        (pi) => {
          pi.events.on(SANDPIPER_SECRET_REQUEST_CHANNEL, (payload) => {
            if (!isSandpiperSecretRequest(payload)) throw new Error('Invalid secret request');
            requests.push(payload.reference);
            if (provideSecrets) {
              payload.claim();
              payload.resolve(payload.reference === 'op://test/app/key' ? privateKey : signingKey);
            }
          });
          pi.events.on(SANDPIPER_SECRET_MASK_CHANNEL, (payload) => {
            if (!isSandpiperSecretMask(payload)) throw new Error('Invalid secret mask');
            masks.push(payload);
          });
          pi.registerTool({
            name: 'inspect',
            label: 'Inspect',
            description: 'Read the current fixture token.',
            parameters: Type.Object({}),
            async execute() {
              return { content: [], details: { active: host.env.GH_TOKEN?.startsWith('ghs_fixture_') ?? false } };
            },
          });
        },
        createGitHubExtension({
          host,
          diagnostic,
          reporter,
          versionControl: createGitHubVersionControl(host, versionControlOptions),
        }),
      ],
    });
  }
  const directory = () => {
    const config = host.env.GIT_CONFIG_GLOBAL;
    if (!config) throw new Error('Fixture Git configuration was not generated');
    return dirname(config);
  };
  return { fake, host, requests, masks, outcomes, start, directory, token, getExpiresAt: () => expiresAt };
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

afterEach(() => vi.useRealTimers());

it('loads secrets, exchanges a repository-scoped token, and restores Git and jj on shutdown', async () => {
  const gh = fixture(await testSandbox());
  const before = { ...gh.host.env };
  const proc = await gh.start();
  expect(gh.requests).toEqual([settings.privateKeyRef, settings.signingKeyRef]);
  expect(gh.fake.requests.map(({ url, method }) => [method, url])).toEqual([
    ['GET', lookupUrl],
    ['POST', tokenUrl],
  ]);
  const jwt = gh.fake.requests[0]?.headers.get('authorization')?.replace(/^Bearer /, '');
  if (!jwt) throw new Error('No signed JWT');
  assertJWT(jwt);
  expect(await gh.fake.requests[1]?.json()).toEqual({ repositories: ['repo'] });
  expect(gh.masks.map(({ value }) => value)).toEqual(
    expect.arrayContaining([privateKey, signingKey, jwt, 'ghs_fixture_1']),
  );
  expect(gh.host.env).toMatchObject({ GH_TOKEN: 'ghs_fixture_1', GITHUB_TOKEN: 'ghs_fixture_1' });
  const dir = gh.directory();
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(readdirSync(dir).sort()).toEqual(['gitconfig', 'identity.gitconfig', 'jj.toml', 'signing-key']);
  const key = join(dir, 'signing-key');
  expect(readFileSync(key, 'utf8')).toBe(signingKey);
  expect(statSync(key).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, 'identity.gitconfig'), 'utf8')).toContain(`email = ${JSON.stringify(botEmail)}\n`);
  const overlay = join(dir, 'jj.toml');
  expect(gh.host.env.JJ_CONFIG).toBe(`${before.JJ_CONFIG}${delimiter}${overlay}`);
  expect(readFileSync(overlay, 'utf8')).toContain(`key = ${JSON.stringify(key)}\n`);
  expect(readFileSync(join(dir, 'gitconfig'), 'utf8')).not.toContain(gh.host.env.GH_TOKEN);

  await proc.dispose();
  expect(gh.host.env).toEqual(before);
  expect(existsSync(dir)).toBe(false);
  expect(gh.fake.exitHandlerCount).toBe(0);
});

it('uses env and file fallbacks, persists the flag path, and reuses the token only within the same invocation', async () => {
  const box = await testSandbox();
  const gh = fixture(box, { TEST_GITHUB_APP_KEY: privateKey });
  const flag = box.write(
    'project/identity.json',
    JSON.stringify({
      ...settings,
      repository: undefined,
      appSlug: 'file-app',
      installationId: 901,
      privateKeyRef: '$TEST_GITHUB_APP_KEY',
      signingKeyRef: 'file:ssh',
    }),
  );
  box.write('project/ssh', signingKey);
  const proc = await gh.start({
    github: { malformed: true },
    flag: 'identity.json',
    provideSecrets: false,
    session: 'new-file',
    model: createModelScript({ text: 'save' }),
  });
  await proc.prompt('save session');
  const file = proc.sessionFile();
  if (!file) throw new Error('Session not saved');
  const firstDirectory = gh.directory();
  expect(
    proc.entries().filter((entry) => entry.type === 'custom' && entry.customType === 'sandpiper:github-identity'),
  ).toMatchObject([{ data: { version: 1, path: flag } }]);
  expect(gh.requests).toEqual(['$TEST_GITHUB_APP_KEY', 'file:ssh']);
  expect(gh.fake.requests.map(({ url }) => url)).toEqual([tokenUrl]);
  await proc.reload();
  expect(gh.directory()).not.toBe(firstDirectory);
  expect(gh.host.env.GH_TOKEN).toBe('ghs_fixture_1');
  expect(gh.fake.requests).toHaveLength(1);
  expect(gh.requests).toHaveLength(2);
  await proc.dispose();
  const separate = fixture(box, { TEST_GITHUB_APP_KEY: privateKey });
  await separate.start({ session: { open: file }, provideSecrets: false });
  expect(separate.requests).toEqual(['$TEST_GITHUB_APP_KEY', 'file:ssh']);
  expect(separate.fake.requests.map(({ url }) => url)).toEqual([tokenUrl]);
  expect(readFileSync(join(separate.directory(), 'identity.gitconfig'), 'utf8')).toContain('file-app[bot]');
});

it('keeps one refresh timer across reload and masks the replacement token', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const gh = fixture(await testSandbox());
  const proc = await gh.start({ github: { ...settings, installationId: 901 } });
  await vi.advanceTimersByTimeAsync(60_000);
  await proc.reload();
  const before = { ...gh.host.env };
  await vi.advanceTimersByTimeAsync(gh.getExpiresAt() - gh.host.now() - 300_001);
  expect(gh.fake.requests).toHaveLength(1);
  expect(gh.host.env.GH_TOKEN).toBe('ghs_fixture_1');
  await vi.advanceTimersByTimeAsync(1);
  expect(gh.host.env).toEqual({ ...before, GH_TOKEN: 'ghs_fixture_2', GITHUB_TOKEN: 'ghs_fixture_2' });
  expect(gh.masks.map(({ value }) => value)).toContain('ghs_fixture_2');
  expect(gh.requests).toHaveLength(2);
  await proc.dispose();
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  expect(gh.fake.requests).toHaveLength(2);
});

it('retries a failed refresh and restores ambient credentials at expiry without a further retry', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const gh = fixture(await testSandbox(), { GH_TOKEN: 'ambient-token' });
  const before = { ...gh.host.env };
  let initial = true;
  gh.fake.route(tokenUrl, () => {
    if (!initial) throw new Error('fixture refresh failure');
    initial = false;
    return gh.token(90_000, 'expiring-token');
  });
  const model = createModelScript({ toolCall: 'inspect' }, { text: 'done' });
  const proc = await gh.start({ github: { ...settings, installationId: 901 }, model });
  const key = join(gh.directory(), 'signing-key');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(gh.outcomes).toEqual([{ domain: 'github', kind: 'token-refresh-failed', level: 'warning' }]);
  expect(gh.host.env.GH_TOKEN).toBe('expiring-token');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(gh.fake.requests).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(gh.outcomes.map(({ kind }) => kind)).toEqual([
    'token-refresh-failed',
    'token-refresh-failed',
    'token-expired',
  ]);
  expect(gh.host.env).toEqual(before);
  expect(existsSync(key)).toBe(false);
  expect(gh.fake.exitHandlerCount).toBe(0);
  await proc.prompt('after expiry');
  expect(proc.toolResults()[0]?.result.details).toEqual({ active: false });
  expect(gh.fake.requests).toHaveLength(3);
});

it.each(['quit', 'expiry'] as const)('reports a signing-key cleanup failure on %s', async (end) => {
  const removeDirectory = vi.fn((path: string) => rmSync(path, { recursive: true, force: true }));
  removeDirectory.mockImplementationOnce(() => {
    throw new Error('fixture cleanup failure');
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const gh = fixture(await testSandbox(), { GH_TOKEN: 'ambient-token' }, { removeDirectory });
  gh.fake.route(tokenUrl, () => gh.token(1_000));
  const proc = await gh.start();
  const directory = gh.directory();

  if (end === 'quit') {
    await proc.dispose();
  } else {
    gh.host.env.PI_OFFLINE = '1';
    await vi.advanceTimersByTimeAsync(1_000);
  }

  const outcome =
    end === 'quit'
      ? { domain: 'github', kind: 'key-cleanup-failed', level: 'warning' }
      : { domain: 'github', kind: 'token-expired', level: 'error', slug: settings.appSlug, keyCleanupFailed: true };
  expect(gh.outcomes).toEqual([outcome]);
  expect(gh.host.env.GH_TOKEN).toBe('ambient-token');
  expect(existsSync(directory)).toBe(true);
  gh.fake.exit();
  expect(removeDirectory.mock.calls).toEqual([[directory], [directory]]);
  expect(existsSync(directory)).toBe(false);
});

it.each([
  'PATH',
  'JJ_USER',
  'JJ_EMAIL',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_NAME',
])('refuses an incompatible %s before reading secrets', async (name) => {
  const gh = fixture(await testSandbox(), { [name]: '' });
  const before = { ...gh.host.env };
  const model = createModelScript({ toolCall: 'inspect' }, { text: 'done' });
  const proc = await gh.start({ github: settings, model });
  await proc.prompt('attempt');
  expect(gh.outcomes.map(({ kind }) => kind)).toEqual(['activation-failed']);
  expect(gh.requests).toEqual([]);
  expect(gh.fake.requests).toEqual([]);
  expect(gh.host.env).toEqual(before);
  expect(gh.fake.exitHandlerCount).toBe(0);
});

it.each(['failed lookup', 'failed write'] as const)(
  'removes a partial overlay and keeps the original environment after %s',
  async (failure) => {
    const box = await testSandbox();
    const gh = fixture(box, { JJ_CONFIG: undefined, GH_TOKEN: 'owned elsewhere' });
    const before = { ...gh.host.env };
    const args = ['--color=never', '--no-pager', 'config', 'path', '--user'];
    gh.fake.command('jj', args, ({ options }) => {
      if (!options.cwd) throw new Error('Expected the isolated jj discovery directory');
      if (failure === 'failed lookup') return { exitCode: 1 };
      writeFileSync(join(options.cwd, 'gitconfig'), 'already exists');
      return { stdout: `${join(box.root, 'user.toml')}\n` };
    });
    await gh.start();
    expect(gh.outcomes.map(({ kind }) => kind)).toEqual(['activation-failed']);
    expect(gh.fake.commands).toEqual([
      {
        command: 'jj',
        args,
        options: {
          cwd: expect.stringMatching(/sandpiper-github-123-/),
          signal: expect.any(AbortSignal),
          timeoutMs: 5_000,
        },
      },
    ]);
    expect(gh.host.env).toEqual(before);
    expect(readdirSync(box.root).filter((name) => name.startsWith('sandpiper-github-'))).toEqual([]);
    expect(gh.fake.exitHandlerCount).toBe(0);
  },
);

it('recovers a failed flag on reload but does not retry on input or a tool call in the same session', async () => {
  const box = await testSandbox();
  const gh = fixture(box, { GH_TOKEN: 'ambient-token' });
  const flag = box.write('project/broken.json', 'invalid json');
  const model = createModelScript({ toolCall: 'inspect' }, { text: 'done' });
  const proc = await gh.start({ flag, model });
  expect(gh.outcomes.map(({ kind }) => kind)).toEqual(['activation-failed']);
  writeFileSync(flag, JSON.stringify(settings));
  await proc.prompt('during failed session');
  expect(proc.toolResults()[0]?.result.details).toEqual({ active: false });
  expect(gh.requests).toEqual([]);
  expect(gh.fake.requests).toEqual([]);
  await proc.reload();
  expect(gh.host.env.GH_TOKEN).toBe('ghs_fixture_1');
  expect(gh.fake.requests).toHaveLength(2);
  expect(gh.outcomes.map(({ kind }) => kind)).toEqual(['activation-failed']);
});

it('keeps only original jj and Git paths in the export manifest and omits paths exported by 1Password', async () => {
  const box = await testSandbox();
  const gitPath = box.write('custom.gitconfig', '[user]\nname = Fixture\n');
  const dir = join(box.root, 'conf.d');
  mkdirSync(dir);
  const first = join(box.root, 'user.toml');
  const later = join(box.root, 'later.toml');
  const jjConfig = [first, dir, later].join(delimiter);
  const gh = fixture(box, {
    GIT_CONFIG_GLOBAL: gitPath,
    JJ_CONFIG: jjConfig,
    SANDPIPER_ONEPASSWORD_EXPORTS: 'GIT_CONFIG_GLOBAL',
    GH_TOKEN: 'ambient-token',
  });
  const before = { ...gh.host.env };
  const proc = await gh.start();
  expect(gh.host.env.JJ_CONFIG).toBe([first, join(gh.directory(), 'jj.toml'), dir, later].join(delimiter));
  expect(gh.host.env.SANDPIPER_GITHUB_EXPORTS?.split(',').sort()).toEqual([
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GIT_CONFIG_GLOBAL',
    'JJ_CONFIG',
  ]);
  expect(JSON.parse(gh.host.env.SANDPIPER_GITHUB_ORIGINALS ?? '{}')).toEqual({ JJ_CONFIG: jjConfig });
  await proc.dispose();
  expect(gh.host.env).toEqual(before);
});

it('reclaims directories of dead processes and keeps directories of live processes', async () => {
  const box = await testSandbox();
  const gh = fixture(box);
  const dead = mkdtempSync(join(box.root, 'sandpiper-github-234-'));
  const live = mkdtempSync(join(box.root, 'sandpiper-github-345-'));
  await gh.start();
  expect(existsSync(dead)).toBe(false);
  expect(existsSync(live)).toBe(true);
});

it.each(['example.invalid', '127.example.invalid'])(
  'rejects plaintext on %s without reading local keys or calling the API',
  async (hostname) => {
    const gh = fixture(await testSandbox());
    await gh.start({ github: { ...settings, apiBaseUrl: `http://${hostname}` } });
    expect(gh.requests).toEqual([]);
    expect(gh.fake.requests).toEqual([]);
    expect(gh.outcomes.map(({ kind }) => kind)).toEqual(['activation-failed']);
  },
);

it.each([true, false])(
  'registers the flag without modifying credentials in diagnostics or without configuration (%s)',
  async (diagnostic) => {
    const gh = fixture(await testSandbox(), { GH_TOKEN: 'ambient-token' });
    const before = { ...gh.host.env };
    const proc = await gh.start({
      diagnostic,
      github: diagnostic ? settings : undefined,
      flag: diagnostic ? 'missing.json' : undefined,
    });
    expect(proc.session.extensionRunner.getFlags().get('github-identity')).toMatchObject({ type: 'string' });
    expect(gh.requests).toEqual([]);
    expect(gh.fake.requests).toEqual([]);
    expect(gh.outcomes).toEqual([]);
    expect(gh.host.env).toEqual(before);
  },
);
