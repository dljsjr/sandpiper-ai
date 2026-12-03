import { join } from 'node:path';
import { CONFIG_DIR_NAME, ProjectTrustStore, parseArgs } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { createOnePasswordLoader, type LoadedOnePasswordEnvironment } from '../../extensions/onepassword/backend.js';
import { createOnePasswordExtension } from '../../extensions/onepassword/index.js';
import { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { createReporter } from '../../extensions/system/reporter.js';
import { requestSecret, type SecretEventBus } from '../core/src/secret-channel.js';
import { bootstrapOnePassword } from './onepassword_bootstrap.js';
import { main, type StandaloneDeps } from './standalone_main.js';

const envName = 'SANDPIPER_TEST_ONEPASSWORD_KEY';
const reference = 'op://test/item/password';
const globalConfig = { keychainService: 'sandpiper-global', environmentId: 'global-env' };
const projectConfig = { keychainService: 'sandpiper-project', environmentId: 'project-env' };
const exported = 'exported-secret';
const resolved = 'referenced-secret';

type Pi = Awaited<ReturnType<StandaloneDeps['loadPi']>>;
type LoadEnvironment = (config: typeof globalConfig) => Promise<LoadedOnePasswordEnvironment>;

async function fixture() {
  const box = await testSandbox();
  const env: NodeJS.ProcessEnv = {
    [envName]: 'old-value',
    SANDPIPER_STANDALONE_PACKAGE_DIR: '/sandbox/product',
  };
  const loadEnvironment = vi.fn<LoadEnvironment>(async () => ({
    variables: [{ name: envName, value: exported }],
    readVariables: async () => [],
    resolveSecret: async () => resolved,
  }));
  const output = { writeStdout: vi.fn(async () => {}), writeStderr: vi.fn() };
  return {
    box,
    env,
    loadEnvironment,
    output,
    globalSettings: (onepassword: unknown, defaultProjectTrust?: string) =>
      box.write('agent/settings.json', JSON.stringify({ onepassword, defaultProjectTrust })),
    projectSettings: (onepassword: unknown) =>
      box.write(`project/${CONFIG_DIR_NAME}/settings.json`, JSON.stringify({ onepassword })),
    invocation(args: readonly string[] = []) {
      const test = createTestHost({ argv: ['bun', 'sandpiper', ...args], cwd: box.cwd, homeDir: box.home, env });
      const { host } = test;
      const startup = new OnePasswordStartup({ env: host.env, now: host.now, loadEnvironment });
      const run = vi.fn<Pi['main']>().mockResolvedValue(0);
      const loadPi = vi.fn<StandaloneDeps['loadPi']>(async () => ({
        VERSION: '4.5.6',
        applyAgentDirArg: (args) => ({ kind: 'ok', args, agentDir: undefined }),
        getAgentDir: () => box.agentDir,
        parseArgs,
        main: run,
      }));
      const deps = {
        host,
        output,
        startDir: '/sandbox/product/dist',
        resolvePiMetadata: () => ({ packageDir: '/sandbox/pi', version: '1.2.3' }),
        loadPi,
        onePassword: startup,
        bootstrapOnePassword,
        createExtensionFactories: async ({ onePassword, reporter }) => [
          createOnePasswordExtension({ reporter }, onePassword),
        ],
        tattlerTransport: createTestTattlerTransport().transport,
        resolveTattlerRuntimeDir: async () => undefined,
      } satisfies StandaloneDeps;
      return { test, deps, run };
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function bindExtension({ box, output }: Fixture, startup: OnePasswordStartup, diagnostic = false) {
  const model = createModelScript({ toolCall: 'value' }, { text: 'done' });
  let bus: SecretEventBus | undefined;
  const proc = await testSession(box, model, {
    mode: 'tui',
    tools: ['value'],
    extensions: [
      createOnePasswordExtension({ diagnostic, reporter: createReporter(output.writeStderr) }, startup),
      (pi) => {
        bus = pi.events;
        pi.registerTool({
          name: 'value',
          label: 'Fixture value',
          description: 'Return the example value',
          parameters: Type.Object({}),
          async execute() {
            return { content: [{ type: 'text', text: exported }], details: {} };
          },
        });
      },
    ],
  });
  if (bus === undefined) throw new Error('Missing extension event bus');
  return { bus, proc, model };
}

it.each([false, true])('exports from the selected profile before Pi starts (resume: %s)', async (resume) => {
  const f = await fixture();
  const { box } = f;
  f.globalSettings(projectConfig, 'always');
  f.projectSettings(globalConfig);
  const defaultAgentDir = join(box.root, 'default-agent');
  box.write('default-agent/settings.json', JSON.stringify({ onepassword: globalConfig }));
  f.env.SANDPIPER_ONEPASSWORD_EXPORTS = 'PARENT_ONLY_KEY';
  f.env.PARENT_ONLY_KEY = 'must-not-inherit';

  let saved: string | undefined;
  if (resume) {
    const seed = await testSession(box, createModelScript({ text: 'saved response' }), { session: 'new-file' });
    await seed.prompt('seed');
    saved = seed.sessionFile();
    if (!saved) throw new Error('Expected a saved session');
    await seed.dispose();
  }
  const args = saved ? ['--session-dir', box.sessionDir, '--session', saved] : ['--no-session'];
  const { deps, test, run } = f.invocation(['--agent-dir', box.agentDir, '-p', ...args]);
  let selectedDir = defaultAgentDir;
  const pi = await deps.loadPi();
  deps.loadPi.mockResolvedValue({
    ...pi,
    applyAgentDirArg: ([flag, path, ...rest]) => {
      expect(flag).toBe('--agent-dir');
      if (!path) throw new Error('Missing selected profile');
      selectedDir = path;
      return { kind: 'ok', agentDir: path, args: rest };
    },
    getAgentDir: () => selectedDir,
  });
  const keychainArgs = [
    'find-generic-password',
    '-s',
    projectConfig.keychainService,
    '-w',
    join(box.home, 'Library', 'Keychains', 'login.keychain-db'),
  ];
  test.command('/usr/bin/security', keychainArgs, { stdout: 'fixture-token\n' });
  const listSecrets = vi.fn(async () => [{ name: envName, value: exported, concealed: true }]);
  const resolve = vi.fn(async () => resolved);
  const createClient = vi.fn(async () => ({ environments: { listSecrets }, secrets: { resolve } }));
  deps.onePassword = new OnePasswordStartup({
    env: deps.host.env,
    now: deps.host.now,
    loadEnvironment: createOnePasswordLoader(deps.host, createClient),
  });
  const observed: NodeJS.ProcessEnv[] = [];
  const sessions: (string | undefined)[] = [];
  const secrets: string[] = [];
  run.mockImplementation(async (_args, { extensionFactories }) => {
    observed.push({ ...deps.host.env });
    const proc = await testSession(box, createModelScript(), {
      session: saved ? { open: saved } : 'memory',
      extensions: [
        ...extensionFactories,
        (pi) => {
          pi.on('session_start', async () => {
            const request = requestSecret(pi.events, reference);
            if (!request.claimed) throw new Error('Expected a claimed request');
            secrets.push(await request.value);
            expect(requestSecret(pi.events, '$FALLBACK_KEY')).toEqual({ claimed: false });
            expect(requestSecret(pi.events, 'file:/unused')).toEqual({ claimed: false });
          });
        },
      ],
    });
    sessions.push(proc.sessionFile());
    if (saved)
      expect(proc.entries()).toContainEqual(
        expect.objectContaining({ type: 'message', message: expect.objectContaining({ role: 'assistant' }) }),
      );
    return 0;
  });

  expect(await main(deps)).toBe(0);

  expect(selectedDir).toBe(box.agentDir);
  expect(run).toHaveBeenCalledExactlyOnceWith(['--agent-dir', box.agentDir, '-p', ...args], expect.anything());
  expect(observed).toEqual([expect.objectContaining({ [envName]: exported, SANDPIPER_ONEPASSWORD_EXPORTS: envName })]);
  expect(observed[0]).not.toHaveProperty('PARENT_ONLY_KEY');
  expect(sessions).toEqual([saved]);
  expect(secrets).toEqual([resolved]);
  expect(test.commands).toEqual([
    { command: '/usr/bin/security', args: keychainArgs, options: { env: {}, timeoutMs: 5_000 } },
  ]);
  expect(createClient).toHaveBeenCalledExactlyOnceWith('fixture-token');
  expect(listSecrets).toHaveBeenCalledExactlyOnceWith(projectConfig.environmentId, true);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(reference);
});

it('reuses the loaded Environment for secret requests and tool masks on rebinding', async () => {
  const f = await fixture();
  f.globalSettings(globalConfig);
  const { deps } = f.invocation();
  expect(await main(deps)).toBe(0);

  for (let runtime = 0; runtime < 2; runtime++) {
    const { bus, proc, model } = await bindExtension(f, deps.onePassword);
    const request = requestSecret(bus, reference);
    if (!request.claimed) throw new Error('Expected a claimed request');
    await expect(request.value).resolves.toBe(resolved);
    await proc.prompt('return the fixture value');
    expect(model.requests[1]?.messages.find((message) => message.role === 'toolResult')?.content).toEqual([
      { type: 'text', text: `[masked:${envName}]` },
    ]);
    await proc.dispose();
  }
  expect(f.loadEnvironment).toHaveBeenCalledExactlyOnceWith(globalConfig);
});

it('does not claim secrets when neither settings file configures 1Password', async () => {
  const f = await fixture();
  const { deps } = f.invocation();
  expect(await main(deps)).toBe(0);

  const { bus, proc } = await bindExtension(f, deps.onePassword);
  expect(f.loadEnvironment).not.toHaveBeenCalled();
  expect(deps.host.env[envName]).toBe('old-value');
  expect(requestSecret(bus, reference)).toEqual({ claimed: false });
  expect(proc.ui.filter(({ kind }) => kind === 'notify')).toEqual([]);
});

it.each(['--help', '--version', '--offline', '--mode'])('does not load the Environment on %s', async (arg) => {
  const f = await fixture();
  f.globalSettings(globalConfig);
  const { deps } = f.invocation([arg]);

  expect(await main(deps)).toBe(0);

  expect(f.loadEnvironment).not.toHaveBeenCalled();
  expect(deps.host.env[envName]).toBe('old-value');
});

it('skips the Environment if PI_OFFLINE is truthy', async () => {
  const f = await fixture();
  f.env.PI_OFFLINE = 'YeS';
  f.globalSettings(globalConfig);
  const { deps } = f.invocation();

  expect(await main(deps)).toBe(0);

  expect(f.loadEnvironment).not.toHaveBeenCalled();
});

it.each([
  { args: [], savedTrust: undefined, expected: globalConfig },
  { args: ['--approve'], savedTrust: undefined, expected: globalConfig },
  { args: [], savedTrust: true, expected: projectConfig },
  { args: ['--no-approve'], savedTrust: true, expected: globalConfig },
])(
  'only uses project settings when already trusted ($args, saved=$savedTrust)',
  async ({ args, savedTrust, expected }) => {
    const f = await fixture();
    f.globalSettings(globalConfig);
    f.projectSettings(projectConfig);
    if (savedTrust !== undefined) new ProjectTrustStore(f.box.agentDir).set(f.box.cwd, savedTrust);
    const { deps } = f.invocation(args);

    expect(await main(deps)).toBe(0);

    expect(f.loadEnvironment).toHaveBeenCalledExactlyOnceWith(expected);
  },
);

it('reports a startup error once in the session UI and rejects op:// requests without exporting', async () => {
  const f = await fixture();
  f.globalSettings(globalConfig);
  f.loadEnvironment.mockRejectedValue(new Error('fixture failure'));
  const { deps, run, test } = f.invocation();
  const notices: string[][] = [];
  run.mockImplementation(async () => {
    for (let runtime = 0; runtime < 2; runtime++) {
      const { bus, proc } = await bindExtension(f, deps.onePassword);
      notices.push(proc.ui.filter((event) => event.kind === 'notify').map(({ level }) => level));
      const request = requestSecret(bus, reference);
      if (!request.claimed) throw new Error('Expected a claimed request');
      await expect(request.value).rejects.toBeInstanceOf(Error);
      await proc.dispose();
    }
    return 0;
  });

  expect(await main(deps)).toBe(0);
  test.exit();

  expect(notices).toEqual([['error'], []]);
  expect(f.output.writeStderr).not.toHaveBeenCalled();
  expect(deps.host.env[envName]).toBe('old-value');
});

it('leaves the inherited value unchanged if no complete export can be made', async () => {
  const f = await fixture();
  f.globalSettings(globalConfig);
  f.loadEnvironment.mockResolvedValue({
    variables: [
      { name: envName, value: exported },
      { name: 'NAME,WITH_COMMA', value: 'not representable' },
    ],
    readVariables: async () => [],
    resolveSecret: async () => 'unused',
  });
  const { deps } = f.invocation();

  expect(await main(deps)).toBe(0);

  expect(deps.onePassword.startupFailure?.kind).toBe('startup-failed');
  expect(deps.host.env[envName]).toBe('old-value');
  expect(deps.host.env.SANDPIPER_ONEPASSWORD_EXPORTS).toBeUndefined();
});

it('reports malformed configuration once on exit if no session starts and never loads the Environment', async () => {
  const f = await fixture();
  f.globalSettings({ ...globalConfig, environmentId: '' });
  const { deps, test } = f.invocation();

  expect(await main(deps)).toBe(0);
  expect(f.output.writeStderr).not.toHaveBeenCalled();
  test.exit();
  test.exit();

  expect(f.loadEnvironment).not.toHaveBeenCalled();
  expect(f.output.writeStderr).toHaveBeenCalledOnce();
});

it('does not expose a loaded Environment in diagnostic mode', async () => {
  const f = await fixture();
  f.globalSettings(globalConfig);
  const { deps } = f.invocation();
  expect(await main(deps)).toBe(0);

  const { bus, proc } = await bindExtension(f, deps.onePassword, true);

  expect(requestSecret(bus, reference)).toEqual({ claimed: false });
  expect(proc.ui.filter(({ kind }) => kind === 'notify')).toEqual([]);
});
