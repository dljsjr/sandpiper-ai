import type { TurnEndEventResult } from '@earendil-works/pi-coding-agent';
import { createContextManagementExtension } from 'pi-session';
import { expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

it('records model and usage reports without losing earlier turn-end entries or continuing the run', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const model = createModelScript({ text: 'done' });
  const earlier = { type: 'custom', customType: 'test:earlier', data: {} } as const;
  const proc = await startProcess(box, model, {
    extensions: [
      (pi) => {
        pi.on('turn_end', (event): TurnEndEventResult => ({ entries: [...event.entries, earlier] }));
      },
      createContextManagementExtension(),
    ],
  });
  onTestFinished(() => proc.dispose());
  const activeModel = proc.session.model;
  if (!activeModel) throw new Error('The harness did not select a model');
  await proc.session.setModel({ ...activeModel, contextWindow: 4_000 });

  await proc.prompt('A prompt with enough tokens to cross the first reporting threshold. '.repeat(36));

  expect(model.requests).toHaveLength(1);
  expect(proc.entries().filter((entry) => entry.type === 'custom' || entry.type === 'custom_message')).toMatchObject([
    {
      customType: 'sandpiper:model',
      display: false,
      details: { version: 1, id: activeModel.id, provider: activeModel.provider, name: activeModel.name },
    },
    earlier,
    {
      customType: 'sandpiper:context-usage',
      display: false,
      details: { version: 1, percentUsed: expect.any(Number), contextWindow: 4_000 },
    },
  ]);
});
