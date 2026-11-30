import { createEventBus, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import type { SandpiperSecretMask } from '../../packages/core/src/secret-channel.js';
import { createOnePasswordExtension } from './index.js';
import { OnePasswordStartup, REFRESH_INTERVAL_MS } from './startup.js';

type Handler = (event: unknown, ctx: unknown) => unknown;

async function setup() {
  let time = 1_000_000;
  const env: NodeJS.ProcessEnv = {};
  const readVariables = vi.fn<() => Promise<readonly SandpiperSecretMask[]>>();
  const startup = new OnePasswordStartup({
    loadEnvironment: async () => ({
      variables: [{ name: 'MODEL_KEY', value: 'model-secret' }],
      readVariables,
      resolveSecret: async () => 'unused',
    }),
    now: () => time,
    env,
  });
  await startup.initialize(() => ({ keychainService: 'sandpiper-test', environmentId: 'test-environment' }));

  const handlers = new Map<string, Handler>();
  const pi = {
    events: createEventBus(),
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  await createOnePasswordExtension({}, startup)(pi);
  const notify = vi.fn();
  const ctx = { hasUI: true, ui: { notify } };
  return {
    env,
    notify,
    readVariables,
    startTurn: async () => {
      time += REFRESH_INTERVAL_MS;
      await handlers.get('before_agent_start')?.({ type: 'before_agent_start' }, ctx);
    },
    toolResult: (text: string) =>
      handlers.get('tool_result')?.({ type: 'tool_result', content: [{ type: 'text', text }] }, ctx),
  };
}

describe('1Password extension refresh', () => {
  it('applies an Environment change before a turn and masks the new value', async () => {
    const harness = await setup();
    harness.readVariables.mockResolvedValue([{ name: 'MODEL_KEY', value: 'rotated-model-secret' }]);

    await harness.startTurn();

    expect(harness.env.MODEL_KEY).toBe('rotated-model-secret');
    expect(harness.toolResult('rotated-model-secret')).toEqual({
      content: [{ type: 'text', text: '[masked:MODEL_KEY]' }],
    });
  });

  it('warns and keeps the current values when the refresh fails', async () => {
    const harness = await setup();
    harness.readVariables.mockRejectedValue(new Error('connection reset'));

    await harness.startTurn();

    expect(harness.env.MODEL_KEY).toBe('model-secret');
    expect(harness.notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'warning');
  });
});
