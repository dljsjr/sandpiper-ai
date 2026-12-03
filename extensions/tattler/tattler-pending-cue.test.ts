import { describe, expect, onTestFinished, test } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import {
  type SystemNotificationSender,
  SystemNotificationSourceType,
} from '../../packages/core/src/system-notification.js';
import { createTattlerPendingInboxNotifier, trackAgentRun } from './tattler-pending-cue';

type SentCue = Parameters<SystemNotificationSender['sendMessage']>;

function recordingSender(sent: SentCue[]): SystemNotificationSender {
  return {
    sendMessage(...call) {
      sent.push(call);
    },
  };
}

describe('Tattler pending inbox cue', () => {
  test('dedupes while pending and can cue again after reset', () => {
    const sent: SentCue[] = [];
    let pendingCount = 1;
    const notifier = createTattlerPendingInboxNotifier(
      recordingSender(sent),
      () => pendingCount,
      () => true,
    );

    notifier.notify();
    notifier.notify();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0]).toMatchObject({
      display: false,
      details: {
        sourceType: SystemNotificationSourceType.PeerMessage,
        sourceId: 'tattler-pending-inbox',
        instructions: expect.stringContaining('call the tattler_receive tool'),
      },
    });
    expect(sent[0]?.[0].details.data).toEqual({ pendingMessageCount: 1 });

    pendingCount = 2;
    notifier.reset();
    notifier.notify();

    expect(sent).toHaveLength(2);
    expect(sent[1]?.[0].details.data).toEqual({ pendingMessageCount: 2 });
  });

  test('steers into a running agent loop', () => {
    const sent: SentCue[] = [];
    const notifier = createTattlerPendingInboxNotifier(
      recordingSender(sent),
      () => 1,
      () => true,
    );

    notifier.notify();

    expect(sent[0]?.[1]).toEqual({ deliverAs: 'steer', triggerTurn: true });
  });

  test('does not start a run when the agent is busy outside a run', () => {
    const sent: SentCue[] = [];
    const notifier = createTattlerPendingInboxNotifier(
      recordingSender(sent),
      () => 1,
      () => false,
    );

    notifier.notify();

    expect(sent[0]?.[1]).toEqual({ deliverAs: 'steer', triggerTurn: false });
  });
});

describe('agent run tracking', () => {
  test('is active from Pi agent_start until agent_settled, including agent_end', async () => {
    const box = await createSandbox();
    onTestFinished(() => box.dispose());
    const states: boolean[] = [];
    const proc = await startProcess(box, createModelScript({ text: 'done' }), {
      extensions: [
        (pi) => {
          const isActive = trackAgentRun(pi);
          const observe = () => {
            states.push(isActive());
          };
          pi.on('before_agent_start', observe);
          pi.on('agent_start', observe);
          pi.on('agent_end', observe);
          pi.on('agent_settled', observe);
        },
      ],
    });
    onTestFinished(() => proc.dispose());

    await proc.prompt('Start one run');

    expect(states).toEqual([false, true, true, false]);
  });
});
