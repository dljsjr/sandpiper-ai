import { parseArgs } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { main, type StandaloneDeps } from './standalone_main.js';

function invocation(args: string[], env: NodeJS.ProcessEnv = {}) {
  const test = createTestHost({
    argv: ['bun', 'sandpiper', ...args],
    env: { SANDPIPER_STANDALONE_PACKAGE_DIR: '/sandbox/product', ...env },
  });
  const { host } = test;
  const run = vi.fn<Awaited<ReturnType<StandaloneDeps['loadPi']>>['main']>().mockResolvedValue(7);
  const deps = {
    host,
    output: { writeStdout: vi.fn(async () => {}), writeStderr: vi.fn() },
    startDir: '/sandbox/product/dist',
    resolvePiMetadata: () => ({ packageDir: '/sandbox/pi', version: '1.2.3' }),
    loadPi: vi.fn<StandaloneDeps['loadPi']>(async () => ({
      VERSION: '4.5.6',
      applyAgentDirArg: (args: string[]) => ({ kind: 'ok' as const, args, agentDir: undefined }),
      getAgentDir: () => '/sandbox/agent',
      parseArgs,
      main: run,
    })),
    onePassword: new OnePasswordStartup({
      env: host.env,
      now: host.now,
      loadEnvironment: async () => {
        throw new Error('Unexpected 1Password load');
      },
    }),
    bootstrapOnePassword: vi.fn(async () => {}),
    createExtensionFactories: vi.fn<StandaloneDeps['createExtensionFactories']>().mockResolvedValue([]),
    tattlerTransport: {
      listen: () => {
        throw new Error('Unexpected listen');
      },
      probeSocket: async () => {
        throw new Error('Unexpected socket probe');
      },
      sendAgentMessage: async () => {
        throw new Error('Unexpected send');
      },
    },
    resolveTattlerRuntimeDir: vi.fn<StandaloneDeps['resolveTattlerRuntimeDir']>().mockResolvedValue('/sandbox/runtime'),
  } satisfies StandaloneDeps;
  return { test, deps, run };
}

it('returns a failure and writes one diagnostic for an invalid inherited secret marker', async () => {
  const { deps, run, test } = invocation([], { SANDPIPER_GITHUB_ORIGINALS: 'invalid JSON' });

  expect(await main(deps)).toBe(1);

  expect(deps.output.writeStderr).toHaveBeenCalledOnce();
  expect(test.title).toBeUndefined();
  expect(deps.loadPi).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it('reports an invalid agent directory argument before resolving startup paths', async () => {
  const { deps, run } = invocation(['--agent-dir']);
  const { VERSION } = await deps.loadPi();
  const parse = vi.fn(parseArgs);
  const getAgentDir = vi.fn(() => '/unused');
  deps.loadPi.mockResolvedValue({
    parseArgs: parse,
    VERSION,
    getAgentDir,
    main: run,
    applyAgentDirArg: () => ({ kind: 'error', message: 'fixture argument error' }),
  });

  expect(await main(deps)).toBe(1);

  expect(deps.output.writeStderr).toHaveBeenCalledOnce();
  expect(parse).not.toHaveBeenCalled();
  expect(getAgentDir).not.toHaveBeenCalled();
  expect(deps.createExtensionFactories).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it('reports an unavailable Tattler runtime once at first session start, not before a session', async () => {
  const { deps, run } = invocation([]);
  deps.resolveTattlerRuntimeDir.mockImplementation(async (warn) => {
    warn({ domain: 'tattler', kind: 'runtime-dir-unavailable', level: 'warning', cause: 'fixture directory failure' });
    return undefined;
  });
  const box = await createSandbox();
  onTestFinished(() => box.dispose());

  expect(await main(deps)).toBe(7);
  expect(deps.output.writeStderr).not.toHaveBeenCalled();

  const proc = await startProcess(box, createModelScript(), {
    mode: 'tui',
    extensions: run.mock.calls[0]![1].extensionFactories,
  });
  onTestFinished(() => proc.dispose());
  await proc.newSession();

  expect(proc.lifecycle.filter((event) => event.type === 'session_start')).toHaveLength(2);
  expect(proc.ui.filter((event) => event.kind === 'notify')).toMatchObject([{ level: 'warning' }]);
});

it.each(['--version', '-v'])('prints both versions without starting a session for %s', async (flag) => {
  const { deps, run } = invocation([flag]);

  expect(await main(deps)).toBe(0);

  expect(deps.output.writeStdout).toHaveBeenCalledExactlyOnceWith('Sandpiper 4.5.6\nPi 1.2.3');
  expect(deps.bootstrapOnePassword).not.toHaveBeenCalled();
  expect(deps.createExtensionFactories).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it('leaves invalid arguments to Pi instead of printing the version', async () => {
  const args = ['--version', '--mode'];
  const { deps, run } = invocation(args);

  expect(await main(deps)).toBe(7);

  expect(deps.output.writeStdout).not.toHaveBeenCalled();
  expect(deps.bootstrapOnePassword).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledExactlyOnceWith(args, { extensionFactories: [] });
});

it.each([
  ['install', 'x', '-v'],
  ['auth', 'check', '--version'],
  ['config', '--version'],
  ['mcp', 'list', '--version'],
])('leaves version arguments for the %s subcommand to Pi', async (...args) => {
  const { deps, run } = invocation(args);

  expect(await main(deps)).toBe(7);

  expect(deps.output.writeStdout).not.toHaveBeenCalled();
  expect(deps.bootstrapOnePassword).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledExactlyOnceWith(args, { extensionFactories: [] });
});

it('prepares the environment before loading Pi, passes the selected paths, and returns the run exit code', async () => {
  const { test, deps, run } = invocation(['--offline', '-p', 'hello'], {
    SANDPIPER_ONEPASSWORD_EXPORTS: 'PARENT_SECRET',
    PARENT_SECRET: 'inherited',
    SANDPIPER_NO_TELEMETRY: '1',
  });
  const loadPi = deps.loadPi.getMockImplementation();
  if (loadPi === undefined) throw new Error('Expected a Pi fake');
  deps.loadPi.mockImplementation(async () => {
    expect(test.title).toBe('sandpiper');
    expect(deps.host.env).toMatchObject({
      AI_AGENT: 'sandpiper',
      AGENT_JOURNAL_DIR: '/sandbox/project/.sandpiper',
      PI_CODING_AGENT_PACKAGE: '/sandbox/pi',
      PI_CODING_AGENT_VERSION: '1.2.3',
      PI_PACKAGE_DIR: '/sandbox/product',
      PI_NO_TELEMETRY: '1',
    });
    expect(deps.host.env).not.toHaveProperty('PARENT_SECRET');
    return loadPi();
  });

  expect(await main(deps)).toBe(7);

  expect(deps.createExtensionFactories).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      agentDir: '/sandbox/agent',
      onePassword: deps.onePassword,
      tattlerRuntimeDir: '/sandbox/runtime',
    }),
  );
  expect(run).toHaveBeenCalledExactlyOnceWith(['--offline', '-p', 'hello'], { extensionFactories: [] });
});
