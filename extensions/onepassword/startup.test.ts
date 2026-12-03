import { describe, expect, it, vi } from 'vitest';
import type { SandpiperSecretMask } from '../../packages/core/src/secret-channel.js';
import type { LoadedOnePasswordEnvironment } from './backend.js';
import { OnePasswordStartup, REFRESH_INTERVAL_MS } from './startup.js';

const config = { onepassword: { keychainService: 'sandpiper-test', environmentId: 'test-environment' } };

function setup(initial: readonly SandpiperSecretMask[]) {
  let time = 1_000_000;
  const env: NodeJS.ProcessEnv = {};
  const readVariables = vi.fn<() => Promise<readonly SandpiperSecretMask[]>>();
  const environment: LoadedOnePasswordEnvironment = {
    variables: initial,
    readVariables,
    resolveSecret: async () => 'unused',
  };
  const startup = new OnePasswordStartup({
    loadEnvironment: async () => environment,
    now: () => time,
    env,
  });
  return {
    env,
    readVariables,
    startup,
    advance(ms: number) {
      time += ms;
    },
    initialize: () => startup.initialize(() => config.onepassword),
  };
}

describe('1Password startup refresh', () => {
  it('reads the Environment again only after the refresh interval', async () => {
    const harness = setup([{ name: 'MODEL_KEY', value: 'model-secret' }]);
    await harness.initialize();
    harness.readVariables.mockResolvedValue([{ name: 'MODEL_KEY', value: 'rotated-model-secret' }]);

    harness.advance(REFRESH_INTERVAL_MS - 1);
    expect(await harness.startup.refresh()).toEqual({ kind: 'skipped' });
    expect(harness.readVariables).not.toHaveBeenCalled();

    harness.advance(1);
    expect(await harness.startup.refresh()).toEqual({
      kind: 'synced',
      changed: [{ name: 'MODEL_KEY', value: 'rotated-model-secret' }],
    });
    expect(harness.env.MODEL_KEY).toBe('rotated-model-secret');
  });

  it('keeps the current values when a read fails, and waits a full interval before the next read', async () => {
    const harness = setup([{ name: 'MODEL_KEY', value: 'model-secret' }]);
    await harness.initialize();
    const before = { ...harness.env };
    harness.readVariables.mockRejectedValueOnce(new Error('connection reset'));

    harness.advance(REFRESH_INTERVAL_MS);
    expect(await harness.startup.refresh()).toMatchObject({ kind: 'refresh-failed' });
    expect(harness.env).toEqual(before);
    expect(await harness.startup.refresh()).toEqual({ kind: 'skipped' });

    harness.readVariables.mockResolvedValue([{ name: 'MODEL_KEY', value: 'model-secret' }]);
    harness.advance(REFRESH_INTERVAL_MS);
    expect(await harness.startup.refresh()).toEqual({ kind: 'synced', changed: [] });
    expect(harness.readVariables).toHaveBeenCalledTimes(2);
  });

  it('never reads when 1Password is not configured or failed at startup', async () => {
    const unconfigured = new OnePasswordStartup({ loadEnvironment: vi.fn(), now: () => 1e12, env: {} });
    await unconfigured.initialize(() => undefined);
    const failed = new OnePasswordStartup({
      loadEnvironment: async () => Promise.reject(new Error('authentication failed')),
      now: () => 1e12,
      env: {},
    });
    await failed.initialize(() => config.onepassword);

    expect(await unconfigured.refresh()).toEqual({ kind: 'skipped' });
    expect(await failed.refresh()).toEqual({ kind: 'skipped' });
  });
});
