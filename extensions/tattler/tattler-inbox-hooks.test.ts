import { createTattlerPendingInbox, TATTLER_PENDING_BATCH_CUSTOM_TYPE } from 'pi-tattler/tattler-inbox';
import { registerTattlerPendingInboxHooks } from 'pi-tattler/tattler-inbox-hooks';
import { buildMessage } from 'pi-tattler/tattler-protocol';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

const emptyInbox = { pending: 0, reserved: 0, handedToTurn: 0, total: 0 };
const handedOff = { ...emptyInbox, handedToTurn: 1, total: 1 };

function pendingInbox(from: string, message: string) {
  const inbox = createTattlerPendingInbox();
  inbox.enqueueAgentMessage(buildMessage('tattler.agent-message.v0', { from, message }));
  return inbox;
}

describe('Tattler inbox delivery', () => {
  test('delivers one hidden batch in a normal Pi run and removes it on message_end', async () => {
    const inbox = pendingInbox('Muninn', 'review note');
    const box = await createSandbox();
    onTestFinished(() => box.dispose());
    const model = createModelScript({ text: 'done' });
    const onPendingInboxEmpty = vi.fn();
    const afterHandoff = vi.fn();
    const afterDelivery = vi.fn();
    const proc = await startProcess(box, model, {
      extensions: [
        (pi) => registerTattlerPendingInboxHooks(pi, inbox, { onPendingInboxEmpty }),
        (pi) => {
          pi.on('before_agent_start', () => {
            afterHandoff(inbox.counts());
          });
          pi.on('message_end', ({ message }) => {
            if (message.role === 'custom' && message.customType === TATTLER_PENDING_BATCH_CUSTOM_TYPE) {
              afterDelivery(inbox.counts(), onPendingInboxEmpty.mock.calls.length);
            }
          });
        },
      ],
    });
    onTestFinished(() => proc.dispose());

    await proc.prompt('Start work');

    expect(afterHandoff).toHaveBeenCalledExactlyOnceWith(handedOff);
    expect(afterDelivery).toHaveBeenCalledExactlyOnceWith(emptyInbox, 1);
    expect(proc.entries().filter((entry) => entry.type === 'custom_message')).toMatchObject([
      {
        customType: TATTLER_PENDING_BATCH_CUSTOM_TYPE,
        display: false,
        details: { kind: 'batch', messages: [expect.objectContaining({ from: 'Muninn', message: 'review note' })] },
      },
    ]);
    expect(model.requests[0]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: [
            {
              type: 'text',
              text: expect.stringMatching(
                /<tattler_inbox pending="1" visibility="hidden">\n {2}<message from="Muninn"[^>]*>review note<\/message>/,
              ),
            },
          ],
        }),
      ]),
    );
  });

  test('releases a handed-off batch on agent_end without a matching message_end', async () => {
    const inbox = pendingInbox('Piper', 'recover me');
    const box = await createSandbox();
    onTestFinished(() => box.dispose());
    const onPendingInboxEmpty = vi.fn();
    const proc = await startProcess(box, createModelScript({ error: 'fixture model error' }), {
      extensions: [
        (pi) => {
          // Pi finalizes the batch before the first model request, so a model error alone cannot suppress delivery.
          pi.on('message_end', ({ message }) => {
            if (message.role === 'custom' && message.customType === TATTLER_PENDING_BATCH_CUSTOM_TYPE) {
              return { message: { ...message, customType: 'test:rewritten-batch' } };
            }
          });
        },
        (pi) => registerTattlerPendingInboxHooks(pi, inbox, { onPendingInboxEmpty }),
      ],
    });
    onTestFinished(() => proc.dispose());

    await proc.prompt('Start work');

    expect(proc.entries().filter((entry) => entry.type === 'custom_message')).toMatchObject([
      { customType: 'test:rewritten-batch' },
    ]);
    expect(inbox.counts()).toEqual({ ...emptyInbox, pending: 1, total: 1 });
    expect(onPendingInboxEmpty).not.toHaveBeenCalled();
  });
});
