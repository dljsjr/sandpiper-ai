import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { createModelScript } from './session-harness.js';
import { testSandbox, testSession } from './test-session.js';

it('delivers queued steering, compacts the session, and uses the summary in the next model request', async () => {
  const box = await testSandbox();
  const steering = `Steer the conversation ${'s'.repeat(500)}`;
  const summary = 'A summary of the discussion before compaction.';
  const answer = 'Reply after compaction.';
  let queued: Promise<string> | undefined;
  const model = createModelScript(
    () => {
      queued = proc.session.steer(steering);
      return fauxAssistantMessage(`First answer ${'a'.repeat(1000)}`);
    },
    { text: `Answer to the steering message ${'b'.repeat(1000)}` },
    { text: summary },
    { text: 'The unfinished turn prefix.' },
    { text: answer },
  );
  const proc = await testSession(box, model, { settings: { compaction: { keepRecentTokens: 10 } } });

  await proc.prompt(`Start the discussion ${'x'.repeat(500)}`);

  expect(await queued).toBe('queued');
  expect(model.requests[1]?.messages).toContainEqual(
    expect.objectContaining({
      role: 'user',
      content: [{ type: 'text', text: steering }],
    }),
  );
  expect(proc.entries()).toContainEqual(
    expect.objectContaining({
      type: 'message',
      message: expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: steering }],
      }),
    }),
  );

  await proc.compact();
  await proc.prompt('Continue the discussion');

  expect(proc.entries()).toContainEqual(
    expect.objectContaining({ type: 'compaction', summary: expect.stringContaining(summary) }),
  );
  expect(model.requests).toHaveLength(5);
  expect(model.requests[4]?.messages).toContainEqual(
    expect.objectContaining({
      role: 'user',
      content: expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: expect.stringContaining(summary) }),
      ]),
    }),
  );
  expect(proc.session.messages.at(-1)).toMatchObject({
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: answer }],
  });
});
