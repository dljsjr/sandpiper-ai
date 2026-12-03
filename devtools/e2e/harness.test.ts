import { existsSync } from 'node:fs';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createIsolatedEnvironment, mockProviderArgs, sourceArgs } from './harness.js';
import { MOCK_MODEL_ID, MOCK_PROVIDER_ID } from './mock-provider.js';

afterEach(() => vi.unstubAllEnvs());

it('keeps the executable path but not parent secrets or session settings', () => {
  vi.stubEnv('PATH', '/fixture/bin');
  vi.stubEnv('PI_PACKAGE_DIR', '/parent/package');
  vi.stubEnv('OPENAI_API_KEY', 'dummy secret');
  const box = createIsolatedEnvironment({ PI_EXAMPLE: 'explicit fixture' });
  onTestFinished(box.cleanup);

  expect(box.env).toMatchObject({ PATH: '/fixture/bin', PI_EXAMPLE: 'explicit fixture' });
  expect(box.env).not.toHaveProperty('PI_PACKAGE_DIR');
  expect(box.env).not.toHaveProperty('OPENAI_API_KEY');
});

it('keeps required paths inside its own sandbox even with overrides, and cleans them up', () => {
  const box = createIsolatedEnvironment({
    HOME: '/parent/home',
    XDG_RUNTIME_DIR: '/parent/runtime',
    SANDPIPER_CODING_AGENT_DIR: '/parent/agent',
    PI_CODING_AGENT_DIR: '/parent/pi',
    GIT_CONFIG_GLOBAL: '/parent/gitconfig',
    JJ_CONFIG: '/parent/jj-config',
  });
  onTestFinished(box.cleanup);
  const second = createIsolatedEnvironment();
  onTestFinished(second.cleanup);

  expect(box.env).toMatchObject({
    SANDPIPER_CODING_AGENT_DIR: box.agentDir,
    PI_CODING_AGENT_DIR: box.agentDir,
    XDG_RUNTIME_DIR: box.runtimeDir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  });
  expect(box.env.HOME).not.toBe('/parent/home');
  expect(box.env.JJ_CONFIG).not.toBe('/parent/jj-config');
  expect(box.runtimeDir).not.toBe(second.runtimeDir);
  expect(existsSync(box.cwd)).toBe(true);
  box.cleanup();
  expect(existsSync(box.root)).toBe(false);
});

it('starts the source CLI offline and pins the model explicitly when the provider is loaded', () => {
  expect(sourceArgs(...mockProviderArgs('/fixture/mock.ts')).slice(1)).toEqual([
    '--offline',
    '--no-session',
    '-e',
    '/fixture/mock.ts',
    '--provider',
    MOCK_PROVIDER_ID,
    '--model',
    MOCK_MODEL_ID,
  ]);
});
