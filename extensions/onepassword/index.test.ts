import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';
import { createModelScript } from '../../devtools/testing/session-harness.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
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
  const proc = await testSession(box, model, {
    mode: 'tui',
    tools: ['read_fixture'],
    extensions: [
      createOnePasswordExtension({}, startup),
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
  expect(proc.ui.filter((event) => event.kind === 'notify').map(({ level }) => level)).toEqual(
    succeeds ? [] : ['warning'],
  );
});
