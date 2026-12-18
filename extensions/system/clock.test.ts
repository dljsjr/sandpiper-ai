import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { registerClockHooks } from 'pi-session/clock';
import { expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

it('records duration from the injected clock after the real Pi run settles', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  let now = Date.parse('2026-11-18T21:04:05Z');
  const model = createModelScript(() => {
    now += 750_000;
    return fauxAssistantMessage('done');
  });
  const proc = await startProcess(box, model, { extensions: [(pi) => registerClockHooks(pi, () => now, 'UTC')] });
  onTestFinished(() => proc.dispose());

  await proc.prompt('Start the run');

  expect(proc.entries().find((entry) => entry.type === 'custom_message')).toMatchObject({
    customType: 'sandpiper:clock',
    content: '<clock currentTime="Wednesday, 2026-11-18 21:04:05 +00:00 (UTC)"/>',
    display: false,
  });
  expect(proc.entries().filter((entry) => entry.type === 'custom')).toMatchObject([
    { customType: 'sandpiper:clock-run', data: { version: 1, durationMs: 750_000 } },
  ]);
});
