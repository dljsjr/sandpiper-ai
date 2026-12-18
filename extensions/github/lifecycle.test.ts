import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { contentText, getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { createToolSearchExtension, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { isSystemNotificationType } from 'pi-system-notifications';
import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';
import {
  createModelScript,
  type HarnessProcess,
  type ProcessOptions,
  type RecordedRequest,
} from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { createSandpiperExtensionFactories } from '../../packages/cli/sandpiper_resources.js';
import { isRecord } from '../../packages/core/src/utils.js';
import { OnePasswordStartup } from '../onepassword/startup.js';
import { createReporter } from '../system/reporter.js';

const now = Date.parse('2026-12-03T20:00:00Z');
const tokenLifetime = 60 * 60_000;
const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const signingKey = 'ssh fixture key';
const token = 'ghs_fixture_installation';
const ambient = 'ghp_fixture_ambient';
const exportedKey = 'fixture_environment_secret';
const otherKey = 'fixture_other_environment_secret';
const onePasswordVariables = [
  { name: 'FIXTURE_ENV_KEY', value: exportedKey },
  { name: 'FIXTURE_OTHER_KEY', value: otherKey },
];
const botName = 'test-app[bot]';
const tokenUrl = 'https://github-fixture.invalid/app/installations/901/access_tokens';
const appKeyRef = 'op://fixture/agent/app-private-key';
const signingKeyRef = 'op://fixture/agent/ssh-signing-key';
const invalidIdentityBody = 'PRIVATE-IDENTITY-FILE-FIXTURE';
const invalidTokenBody = 'PRIVATE-TOKEN-API-FIXTURE';
const secretSdkError = 'PRIVATE-1PASSWORD-SDK-FIXTURE';
const privateProcessError = 'PRIVATE-KEY-CLEANUP-FIXTURE';
const identity = {
  appId: 123,
  botUserId: 42,
  appSlug: 'test-app',
  privateKeyRef: appKeyRef,
  signingKeyRef,
  repository: 'owner/repo',
  installationId: 901,
  committerName: 'Test Maintainer',
  committerEmail: 'maintainer@example.invalid',
  apiBaseUrl: 'https://github-fixture.invalid',
};

async function fixture() {
  const box = await testSandbox();
  const gh = box.write('bin/gh', '#!/bin/sh\nexit 1\n');
  chmodSync(gh, 0o700);
  const identityPath = box.write('project/identity.json', JSON.stringify(identity));
  const git = box.write('stock.gitconfig', '[core]\npager = more\n');
  const jj = box.write('stock-jj.toml', '[user]\nemail = "maintainer@example.invalid"\n');
  const env = { PATH: dirname(gh), GH_TOKEN: ambient, GITHUB_TOKEN: ambient, GIT_CONFIG_GLOBAL: git, JJ_CONFIG: jj };
  const model = createModelScript();
  return {
    box,
    model,
    identityPath,
    env,
    async start(
      options: Omit<ProcessOptions, 'extensions' | 'flags'> & {
        readonly flag?: string;
        readonly probe?: ExtensionFactory;
        readonly onePassword?: 'ready' | 'failed' | 'unconfigured';
        readonly secretFailure?: boolean;
        readonly offline?: boolean;
        readonly brokenApi?: boolean;
        readonly failedProcessProbe?: boolean;
        readonly startedAt?: number;
      } = {},
    ) {
      const {
        flag,
        probe,
        onePassword = 'ready',
        secretFailure,
        offline,
        brokenApi,
        failedProcessProbe,
        startedAt = now,
        ...processOptions
      } = options;
      const fake = createTestHost({
        cwd: box.cwd,
        tmpDir: box.runtimeDir,
        homeDir: box.home,
        uid: statSync(box.root).uid,
        now: startedAt,
        env: { ...env, ...(offline ? { PI_OFFLINE: '1' } : {}) },
      });
      const probeProcess = vi.fn(fake.host.isProcessAlive);
      if (failedProcessProbe) {
        box.write('runtime/sandpiper-github-234-aaaaaa/signing-key', signingKey);
        probeProcess.mockImplementation(() => {
          throw new Error(privateProcessError);
        });
      }
      const host = { ...fake.host, isProcessAlive: probeProcess };
      fake.route(tokenUrl, () => {
        if (brokenApi) return new Response(invalidTokenBody, { status: 201 });
        return Response.json(
          { token, expires_at: new Date(host.now() + tokenLifetime).toISOString() },
          { status: 201 },
        );
      });
      const secrets = vi.fn(async (reference: string) => {
        if (secretFailure) throw new Error(secretSdkError);
        if (reference === appKeyRef) return appKey;
        if (reference === signingKeyRef) return signingKey;
        throw new Error('Unscripted fixture secret');
      });
      const startup = new OnePasswordStartup({
        env: host.env,
        now: host.now,
        loadEnvironment: async () => {
          if (onePassword === 'failed') throw new Error('fixture 1Password startup failure');
          return {
            variables: onePasswordVariables,
            readVariables: async () => onePasswordVariables,
            resolveSecret: secrets,
          };
        },
      });
      if (onePassword !== 'unconfigured') {
        await startup.initialize(() => ({ keychainService: 'fixture', environmentId: 'fixture' }));
      }
      const writeDiagnostic = vi.fn<(message: string) => void>();
      const extensions = [
        createToolSearchExtension(),
        ...createSandpiperExtensionFactories({
          host,
          onePassword: startup,
          agentDir: box.agentDir,
          tattlerRuntimeDir: undefined,
          tattlerTransport: createTestTattlerTransport().transport,
          promptChangeDiffDir: undefined,
          reporter: createReporter(writeDiagnostic),
        }),
      ];
      const proc = await testSession(box, model, {
        mode: 'rpc',
        ...processOptions,
        flags: flag === undefined ? undefined : { 'github-identity': flag },
        extensions: probe === undefined ? extensions : [probe, ...extensions],
      });
      return {
        proc,
        host,
        fake,
        secrets,
        probeProcess,
        writeDiagnostic,
        expire: () => fake.setTime(startedAt + tokenLifetime + 1),
        directory() {
          const activeGit = host.env.GIT_CONFIG_GLOBAL;
          if (activeGit === undefined || activeGit === git) throw new Error('Expected the active Git configuration');
          return dirname(activeGit);
        },
      };
    },
    async prompt(proc: HarnessProcess, text = 'Record the current credentials') {
      model.enqueue({ text: 'fixture reply' });
      await proc.prompt(text);
      return requireRequest(model.requests.at(-1));
    },
  };
}

function requireRequest(request: RecordedRequest | undefined): RecordedRequest {
  if (request === undefined) throw new Error('Missing recorded request');
  return request;
}

function preamble(request: RecordedRequest): string {
  const preamble = getCurrentSystemMessage(request.messages)?.sections?.preamble;
  if (preamble == null) throw new Error('Missing Sandpiper preamble');
  return preamble;
}

function requestNotices(proc: HarnessProcess, request: RecordedRequest): (string | null)[] {
  const byContent = new Map<string, string | null>();
  for (const entry of proc.entries()) {
    if (entry.type !== 'custom_message' || !isSystemNotificationType(entry.customType)) continue;
    const { details } = entry;
    if (!isRecord(details) || details.sourceId !== 'github-identity' || !isRecord(details.data)) continue;
    const credential = details.data.credential;
    if (
      !isRecord(credential) ||
      credential.version !== 1 ||
      !(credential.botName === null || typeof credential.botName === 'string')
    ) {
      throw new Error('Invalid GitHub credential notice');
    }
    byContent.set(contentText(entry.content), credential.botName);
  }
  return request.messages.flatMap((message) => {
    if (message.role !== 'user') return [];
    const notice = byContent.get(contentText(message.content));
    return notice === undefined ? [] : [notice];
  });
}

function alerts(proc: HarnessProcess) {
  return proc.ui.filter((event) => event.kind === 'notify').map(({ level }) => level);
}

function savedFile(proc: HarnessProcess): string {
  const file = proc.sessionFile();
  if (!file) throw new Error('Expected a session file');
  return file;
}

function earlyTurn(event: 'session_start' | 'session_tree' | 'session_compact', detached = false): ExtensionFactory {
  return (pi) => {
    let sent = false;
    const wake = () => {
      if (sent) return;
      sent = true;
      const settled = new Promise<void>((resolve) => {
        const off = pi.on('agent_settled', () => {
          off();
          resolve();
        });
      });
      pi.sendMessage(
        { customType: 'github-fixture:wake', content: 'Early turn', display: false },
        { triggerTurn: true },
      );
      if (!detached) return settled;
    };
    switch (event) {
      case 'session_start':
        pi.on('session_start', wake);
        break;
      case 'session_tree':
        pi.on('session_tree', wake);
        break;
      case 'session_compact':
        pi.on('session_compact', wake);
        break;
    }
  };
}

it.each([
  { state: 'ready', github: true, onePassword: 'ready' },
  { state: 'missing GitHub file', github: false, onePassword: 'ready' },
  { state: 'failed 1Password', github: false, onePassword: 'failed' },
  { state: 'no configuration', github: false, onePassword: 'unconfigured' },
] as const)(
  'describes only active credential capabilities in the first prompt ($state)',
  async ({ state, github, onePassword }) => {
    const f = await fixture();
    const flag = github
      ? f.identityPath
      : state === 'missing GitHub file'
        ? join(f.box.cwd, 'missing.json')
        : undefined;
    const { proc } = await f.start({ flag, onePassword });

    const request = await f.prompt(proc);

    expect(request.systemPrompt.includes('<github_identity>')).toBe(github);
    expect(request.systemPrompt.includes('<onepassword_environment>')).toBe(onePassword === 'ready');
    for (const value of ['FIXTURE_ENV_KEY', 'FIXTURE_OTHER_KEY', exportedKey, otherKey, token]) {
      expect(request.systemPrompt).not.toContain(value);
    }
  },
);

it('omits the GitHub contribution if the token expires before the first prompt', async () => {
  const f = await fixture();
  const start = await f.start({ flag: f.identityPath });
  expect(start.host.env.GH_TOKEN).toBe(token);
  start.expire();

  const request = await f.prompt(start.proc);

  expect(request.systemPrompt).not.toContain('<github_identity>');
  expect(request.systemPrompt).toContain('<onepassword_environment>');
  expect(start.host.env.GH_TOKEN).toBe(ambient);
});

it('keeps both credential sections when an earlier session_start hook starts a turn', async () => {
  const f = await fixture();
  f.model.enqueue({ text: 'early reply' });
  const { proc } = await f.start({ flag: f.identityPath, probe: earlyTurn('session_start') });

  const next = await f.prompt(proc);

  const first = requireRequest(f.model.requests[0]);
  expect(first.systemPrompt).toContain('<github_identity>');
  expect(first.systemPrompt).toContain('<onepassword_environment>');
  expect(preamble(next)).toBe(preamble(first));
  expect(proc.ui.filter((event) => event.kind === 'notify')).toEqual([]);
});

it('corrects a legacy expiry notice once when the saved identity becomes available again', async () => {
  const f = await fixture();
  const first = await f.start({ flag: f.identityPath, session: 'new-file' });
  await f.prompt(first.proc, 'Initial reply');
  first.proc.session.sessionManager.appendCustomMessageEntry(
    'sandpiper:system-notification',
    '<sandpiper_system_notification source_type="harness" source_id="github-identity">Expired</sandpiper_system_notification>',
    false,
    { sourceType: 'harness', sourceId: 'github-identity', data: { credential: { version: 1, botName: null } } },
  );
  const file = savedFile(first.proc);
  await first.proc.dispose();

  const resumed = await f.start({ session: { open: file } });
  await f.prompt(resumed.proc, 'After resume');
  await f.prompt(resumed.proc, 'Next turn');
  const corrections = resumed.proc
    .entries()
    .filter(
      (entry) =>
        entry.type === 'custom_message' &&
        typeof entry.content === 'string' &&
        entry.content.startsWith('<system_notification ') &&
        entry.content.includes('source_id="github-identity"'),
    );
  expect(corrections).toHaveLength(1);
});

it('switches to the saved GitHub identity on another branch without changing the preamble', async () => {
  const f = await fixture();
  f.model.enqueue({ text: 'early branch reply' });
  const seeded = await f.start({ flag: f.identityPath, session: 'new-file', probe: earlyTurn('session_start') });
  await f.prompt(seeded.proc, 'seed');
  const file = savedFile(seeded.proc);
  const leaf = seeded.proc.session.sessionManager.getLeafId();
  if (leaf === null) throw new Error('Missing seed branch');
  await seeded.proc.dispose();
  const alternate = f.box.write('project/alternate.json', JSON.stringify({ ...identity, appSlug: 'alternate' }));
  const started = await f.start({ flag: alternate, session: { open: file } });
  const first = await f.prompt(started.proc);
  expect(preamble(first)).toContain('alternate[bot]');
  const directory = started.directory();

  await started.proc.navigateTree(leaf);
  const second = await f.prompt(started.proc);

  expect(preamble(second)).toBe(preamble(first));
  expect(requestNotices(started.proc, second)).toEqual([botName]);
  expect(started.host.env.GH_TOKEN).toBe(token);
  expect(started.directory()).not.toBe(directory);
  expect(existsSync(directory)).toBe(false);
  expect(started.fake.requests.map(({ url }) => url)).toEqual([tokenUrl, tokenUrl]);
});

it.each(['print', 'json'] as const)(
  'keeps ambient credentials and runs commands after an activation failure in %s mode',
  async (mode) => {
    const f = await fixture();
    const observed: (string | undefined)[] = [];
    const started = await f.start({
      mode,
      flag: join(f.box.cwd, 'missing.json'),
      probe: (pi) => {
        pi.registerCommand('fixture', {
          handler: async () => {
            observed.push(started.host.env.GH_TOKEN);
          },
        });
      },
    });

    await started.proc.command('fixture');

    expect(observed).toEqual([ambient]);
    expect(started.fake.requests).toEqual([]);
    expect(alerts(started.proc)).toEqual([]);
    expect(started.writeDiagnostic).toHaveBeenCalledOnce();
  },
);

it('signals a missing identity once in RPC even with an early turn, without replacing ambient credentials', async () => {
  const f = await fixture();
  f.model.enqueue({ text: 'early reply' });
  const started = await f.start({ flag: join(f.box.cwd, 'missing.json'), probe: earlyTurn('session_start') });

  await f.prompt(started.proc);

  expect(f.model.requests).toHaveLength(2);
  expect(alerts(started.proc)).toEqual(['error']);
  expect(started.host.env.GH_TOKEN).toBe(ambient);
  expect(started.fake.requests).toEqual([]);
});

it.each(['invalid file', 'offline', 'invalid API response', 'claimed secret failure', 'failed process probe'] as const)(
  'preserves the ambient identity and reports %s without exposing private data',
  async (failure) => {
    const f = await fixture();
    const flag = failure === 'invalid file' ? f.box.write('project/bad.json', invalidIdentityBody) : f.identityPath;
    const started = await f.start({
      flag,
      offline: failure === 'offline',
      brokenApi: failure === 'invalid API response',
      secretFailure: failure === 'claimed secret failure',
      failedProcessProbe: failure === 'failed process probe',
    });

    await f.prompt(started.proc);

    const notices = started.proc.ui.filter((event) => event.kind === 'notify');
    expect(notices.map(({ level }) => level)).toEqual(['error']);
    for (const { message } of notices) {
      for (const privateData of [
        invalidIdentityBody,
        invalidTokenBody,
        secretSdkError,
        privateProcessError,
        appKey,
        signingKey,
        token,
      ]) {
        expect(message).not.toContain(privateData);
      }
    }
    expect(started.host.env.GH_TOKEN).toBe(ambient);
    const triedSecrets = ['invalid API response', 'claimed secret failure', 'failed process probe'].includes(failure);
    const fetchedToken = failure === 'invalid API response' || failure === 'failed process probe';
    expect(started.secrets.mock.calls.flat()).toEqual(triedSecrets ? [appKeyRef, signingKeyRef] : []);
    expect(started.fake.requests.map(({ url }) => url)).toEqual(fetchedToken ? [tokenUrl] : []);
    expect(started.probeProcess.mock.calls.flat()).toEqual(failure === 'failed process probe' ? [234] : []);
  },
);

it('cleans up the expired token and directory without changing the frozen prompt', async () => {
  const f = await fixture();
  const started = await f.start({ flag: f.identityPath });
  const first = await f.prompt(started.proc);
  const directory = started.directory();
  started.expire();

  const next = await f.prompt(started.proc);

  expect(existsSync(directory)).toBe(false);
  expect(started.host.env).toMatchObject({ ...f.env, FIXTURE_ENV_KEY: exportedKey });
  expect(started.host.env).not.toHaveProperty('SANDPIPER_GITHUB_EXPORTS');
  expect(preamble(next)).toBe(preamble(first));
  expect(requestNotices(started.proc, next)).toEqual([null]);
  expect(JSON.stringify(next.messages)).not.toContain(token);
  expect(alerts(started.proc)).toEqual(['error']);
  expect(started.fake.requests).toHaveLength(1);
});

it.each([
  { boundary: 'tree', turn: 'normal' },
  { boundary: 'resume', turn: 'normal' },
  { boundary: 'compact', turn: 'normal' },
  { boundary: 'tree', turn: 'early' },
  { boundary: 'compact', turn: 'early' },
  { boundary: 'resume', turn: 'early' },
  { boundary: 'tree', turn: 'detached' },
  { boundary: 'compact', turn: 'detached' },
] as const)(
  'corrects the provider-visible credential state after $boundary ($turn turn)',
  async ({ boundary, turn }) => {
    const f = await fixture();
    const early = turn !== 'normal';
    const first = await f.start({
      flag: f.identityPath,
      session: 'new-file',
      settings: { compaction: { keepRecentTokens: 10 } },
      probe:
        early && boundary !== 'resume'
          ? earlyTurn(boundary === 'tree' ? 'session_tree' : 'session_compact', turn === 'detached')
          : undefined,
    });
    const original = preamble(await f.prompt(first.proc, 'Initial reply'));
    const leaf = first.proc.session.sessionManager.getLeafId();
    if (leaf === null) throw new Error('Missing original branch');
    first.expire();
    expect(requestNotices(first.proc, await f.prompt(first.proc, 'After expiry'))).toEqual([null]);

    if (boundary === 'compact') await f.prompt(first.proc, `Recent context ${'x'.repeat(500)}`);
    const beforeBoundary = f.model.requests.length;
    if (boundary === 'compact') f.model.enqueue({ text: 'Fixture compaction summary' });
    if (early) f.model.enqueue({ text: 'early reply after boundary' });
    let active = first;
    if (boundary === 'tree') {
      await first.proc.navigateTree(leaf);
    } else if (boundary === 'resume') {
      const file = savedFile(first.proc);
      await first.proc.dispose();
      active = await f.start({
        session: { open: file },
        startedAt: now + tokenLifetime + 1,
        probe: early ? earlyTurn('session_start') : undefined,
      });
    } else {
      await first.proc.compact();
    }
    const expected = boundary === 'resume' ? [null, botName] : [null];
    if (early) {
      const request = requireRequest(
        f.model.requests
          .slice(beforeBoundary)
          .find(({ messages }) =>
            messages.some((message) => message.role === 'user' && contentText(message.content) === 'Early turn'),
          ),
      );
      expect(requestNotices(active.proc, request)).toEqual(expected);
      expect(preamble(request)).toBe(original);
    }

    const next = await f.prompt(active.proc, 'After the selected boundary');

    expect(requestNotices(active.proc, next)).toEqual(expected);
    expect(preamble(next)).toBe(original);
    expect(active.host.env.GH_TOKEN).toBe(boundary === 'resume' ? token : ambient);
    expect(alerts(first.proc)).toEqual(['error']);
    if (active !== first) expect(alerts(active.proc)).toEqual([]);
  },
);

it('reuses the token and keys after /new, reloads them on resume, and does not expose their values to the model', async () => {
  const f = await fixture();
  const started = await f.start({
    flag: f.identityPath,
    session: 'new-file',
    probe: (pi) => {
      pi.registerTool({
        name: 'fixture_secrets',
        label: 'Fixture secrets',
        description: 'Return example values',
        parameters: Type.Object({}),
        async execute() {
          return {
            content: [{ type: 'text', text: [appKey, signingKey, token, exportedKey].join('\n') }],
            details: {},
          };
        },
      });
    },
  });
  f.model.enqueue({ toolCall: 'fixture_secrets' }, { text: 'done' });
  await started.proc.prompt('read fixture secrets');
  const result = requireRequest(f.model.requests[1]).messages.find((message) => message.role === 'toolResult');
  expect(result).toBeDefined();
  const toolText = contentText(result!.content);
  for (const value of [appKey, signingKey, token, exportedKey]) expect(toolText).not.toContain(value);
  expect(toolText).toContain('[masked:FIXTURE_ENV_KEY]');
  const saved = savedFile(started.proc);
  const initialDirectory = started.directory();

  await started.proc.newSession();

  expect(started.host.env.GH_TOKEN).toBe(token);
  expect(started.directory()).not.toBe(initialDirectory);
  expect(existsSync(initialDirectory)).toBe(false);
  expect(started.fake.requests).toHaveLength(1);
  expect(started.secrets.mock.calls.flat()).toEqual([appKeyRef, signingKeyRef]);
  const finalDirectory = started.directory();
  await started.proc.dispose();
  expect(existsSync(finalDirectory)).toBe(false);
  const resumed = await f.start({ session: { open: saved } });
  expect(resumed.host.env.GH_TOKEN).toBe(token);
  expect(resumed.fake.requests).toHaveLength(1);
  expect(resumed.secrets.mock.calls.flat()).toEqual([appKeyRef, signingKeyRef]);
  const resumedDirectory = resumed.directory();
  resumed.fake.exit();
  expect(existsSync(resumedDirectory)).toBe(false);
});

it('reclaims stale signing keys only in the invocation temp directory', async () => {
  const f = await fixture();
  const stale = f.box.write('runtime/sandpiper-github-234-aaaaaa/signing-key', signingKey);
  const outside = f.box.write('outer-temp/sandpiper-github-234-aaaaaa/signing-key', signingKey);

  await f.start({ flag: f.identityPath });

  expect(existsSync(stale)).toBe(false);
  expect(existsSync(outside)).toBe(true);
});
