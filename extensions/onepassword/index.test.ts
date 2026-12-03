import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';
import { createOnePasswordExtension } from './index.js';
import { OnePasswordStartup, REFRESH_INTERVAL_MS } from './startup.js';

it.each([true, false])('refreshes the Environment before a turn (success: %s)', async (succeeds) => {
  const box = await testSandbox();
  const fake = createTestHost();
  const readVariables = vi.fn(async () => {
    if (!succeeds) throw new Error('fixture connection reset');
    return [{ name: 'MODEL_KEY', value: 'rotated-model-secret' }];
  });
  const startup = new OnePasswordStartup({
    ...fake.host,
    loadEnvironment: async () => ({
      variables: [{ name: 'MODEL_KEY', value: 'initial-model-secret' }],
      readVariables,
      resolveSecret: async () => 'unused',
    }),
  });
  await startup.initialize(() => ({ keychainService: 'fixture', environmentId: 'fixture' }));
  const model = createModelScript({ toolCall: 'read_fixture' }, { text: 'done' });
  const { reporter, outcomes } = createTestReporter();
  const proc = await testSession(box, model, {
    mode: 'print',
    tools: ['read_fixture'],
    extensions: [
      createOnePasswordExtension({ reporter }, startup),
      (pi) => {
        pi.registerTool({
          name: 'read_fixture',
          label: 'Fixture',
          description: 'Return the fixture Environment value.',
          parameters: Type.Object({}),
          async execute() {
            return { content: [{ type: 'text', text: fake.host.env.MODEL_KEY ?? '' }], details: {} };
          },
        });
      },
    ],
  });

  fake.setTime(REFRESH_INTERVAL_MS);
  await proc.prompt('read the fixture');
  expect(readVariables).toHaveBeenCalledOnce();
  expect(fake.host.env.MODEL_KEY).toBe(succeeds ? 'rotated-model-secret' : 'initial-model-secret');
  const toolResult = model.requests[1]?.messages.find((message) => message.role === 'toolResult');
  expect(toolResult?.content).toEqual([{ type: 'text', text: '[masked:MODEL_KEY]' }]);
  expect(outcomes).toEqual(
    succeeds
      ? []
      : [{ domain: 'onepassword', kind: 'refresh-failed', level: 'warning', cause: 'fixture connection reset' }],
  );
});

it('reports a queued startup failure at session start without a UI, only once', async () => {
  const box = await testSandbox();
  const { reporter, outcomes } = createTestReporter();
  const startup = new OnePasswordStartup({
    ...createTestHost().host,
    loadEnvironment: async () => {
      throw new Error('fixture startup failure');
    },
  });
  await startup.initialize(() => ({ keychainService: 'fixture', environmentId: 'fixture' }));
  const extension = createOnePasswordExtension({ reporter }, startup);
  expect(outcomes).toEqual([]);
  for (let i = 0; i < 2; i++) {
    const proc = await testSession(box, createModelScript(), { mode: 'print', extensions: [extension] });
    expect(proc.ui).toEqual([]);
    await proc.dispose();
  }
  expect(outcomes).toEqual([
    { domain: 'onepassword', kind: 'startup-failed', level: 'error', cause: 'fixture startup failure' },
  ]);
});
