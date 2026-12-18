import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createTattlerPendingInbox, TATTLER_PENDING_BATCH_CUSTOM_TYPE } from 'pi-tattler/tattler-inbox';
import { registerTattlerPendingInboxHooks } from 'pi-tattler/tattler-inbox-hooks';
import { buildMessage, type TattlerAgentMessageV0 } from 'pi-tattler/tattler-protocol';
import {
  createTattlerReceiveDelivery,
  registerTattlerReceiveTool,
  type TattlerReceiveBatchSender,
} from 'pi-tattler/tattler-receive';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

const urgent: TattlerAgentMessageV0 = buildMessage('tattler.agent-message.v0', {
  from: 'Piper',
  message: 'urgent note',
});
const emptyInbox = { pending: 0, reserved: 0, handedToTurn: 0, total: 0 };
const onePending = { ...emptyInbox, pending: 1, total: 1 };
const oneHandedOff = { ...emptyInbox, handedToTurn: 1, total: 1 };

function fixture(isIdle = () => true) {
  const inbox = createTattlerPendingInbox();
  const send = vi.fn<TattlerReceiveBatchSender>();
  const delivery = createTattlerReceiveDelivery(inbox, { isIdle }, send);
  return { inbox, send, delivery };
}

describe('Tattler settlement delivery', () => {
  test('hands off the batch once at settlement, not when delivery is requested', () => {
    const { inbox, send, delivery } = fixture();
    inbox.enqueueAgentMessage(urgent);
    delivery.request();
    expect(send).not.toHaveBeenCalled();

    delivery.settle(false);
    delivery.settle(false);

    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customType: TATTLER_PENDING_BATCH_CUSTOM_TYPE,
        details: expect.objectContaining({
          messages: [expect.objectContaining({ id: urgent.id, message: urgent.message })],
        }),
      }),
      { triggerTurn: true, deliverAs: 'steer' },
    );
    expect(inbox.counts()).toEqual(oneHandedOff);
  });

  test('leaves the batch pending when settlement is not idle', () => {
    const { inbox, send, delivery } = fixture(() => false);
    inbox.enqueueAgentMessage(urgent);
    delivery.request();

    delivery.settle(false);

    expect(send).not.toHaveBeenCalled();
    expect(inbox.counts()).toEqual(onePending);
  });

  test('delivers messages left pending even when the model did not call the receive tool', () => {
    const { inbox, send, delivery } = fixture();
    inbox.enqueueAgentMessage(urgent);

    delivery.settle(false);

    expect(send).toHaveBeenCalledTimes(1);
    expect(inbox.counts()).toEqual(oneHandedOff);
  });

  test('keeps pending messages for the next prompt after an abort without a request', () => {
    const { inbox, send, delivery } = fixture();
    inbox.enqueueAgentMessage(urgent);

    delivery.settle(true);

    expect(send).not.toHaveBeenCalled();
    expect(inbox.counts()).toEqual(onePending);
  });

  test('a receive request permits delivery after one abort, not a later abort', () => {
    const { inbox, send, delivery } = fixture();
    inbox.enqueueAgentMessage(urgent);
    delivery.request();
    delivery.settle(true);
    expect(send).toHaveBeenCalledTimes(1);
    const next: TattlerAgentMessageV0 = buildMessage('tattler.agent-message.v0', {
      from: 'Piper',
      message: 'later note',
    });
    inbox.enqueueAgentMessage(next);

    delivery.settle(true);

    expect(send).toHaveBeenCalledTimes(1);
    expect(inbox.snapshot().find((item) => item.message.id === next.id)?.state).toBe('pending');
  });

  test('does not start a synthetic turn for an empty inbox', () => {
    const { inbox, send, delivery } = fixture();
    delivery.request();

    delivery.settle(false);

    expect(send).not.toHaveBeenCalled();
    expect(inbox.counts()).toEqual(emptyInbox);
  });

  test('releases the reserved batch when synthetic turn handoff throws', () => {
    const { inbox, send, delivery } = fixture();
    inbox.enqueueAgentMessage(urgent);
    send.mockImplementation(() => {
      throw new Error('handoff failed');
    });
    delivery.request();

    delivery.settle(false);

    expect(send).toHaveBeenCalledTimes(1);
    expect(inbox.counts()).toEqual(onePending);
  });

  test('keeps the batch pending when the idle check throws', () => {
    const { inbox, send, delivery } = fixture(() => {
      throw new Error('context unavailable');
    });
    inbox.enqueueAgentMessage(urgent);
    delivery.request();

    expect(() => delivery.settle(false)).not.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(inbox.counts()).toEqual(onePending);
  });
});

test('tattler_receive terminates the tool turn and Pi starts a new run with the pending batch', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const inbox = createTattlerPendingInbox();
  const model = createModelScript(
    () => {
      inbox.enqueueAgentMessage(urgent);
      return fauxAssistantMessage(fauxToolCall('tattler_receive', {}), { stopReason: 'toolUse' });
    },
    { text: 'received' },
  );
  const proc = await startProcess(box, model, {
    extensions: [
      (pi) => {
        registerTattlerPendingInboxHooks(pi, inbox);
        registerTattlerReceiveTool(pi, inbox, { isIdle: () => true });
      },
    ],
  });
  onTestFinished(() => proc.dispose());
  expect(proc.session.getToolDefinition('tattler_receive')).toMatchObject({ exposure: 'deferred' });
  proc.session.setActiveToolsByName(['tattler_receive']);

  await proc.prompt('Do some work');

  expect(proc.toolResults()).toMatchObject([
    {
      toolName: 'tattler_receive',
      isError: false,
      result: { terminate: true },
    },
  ]);
  expect(model.requests).toHaveLength(2);
  expect(model.requests[0]?.toolNames).toEqual(['tattler_receive']);
  expect(model.requests[1]?.messages.at(-1)).toMatchObject({
    role: 'user',
    content: [{ type: 'text', text: expect.stringContaining(urgent.message) }],
  });
  expect(proc.entries().filter((entry) => entry.type === 'custom_message')).toMatchObject([
    {
      customType: TATTLER_PENDING_BATCH_CUSTOM_TYPE,
      details: { kind: 'batch', messages: [expect.objectContaining({ id: urgent.id })] },
    },
  ]);
  expect(inbox.counts()).toEqual(emptyInbox);
});
