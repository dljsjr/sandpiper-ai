import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Component } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import {
  drainPendingInboxToBatch,
  type TattlerPendingBatchCustomMessage,
  type TattlerPendingInbox,
} from './tattler-inbox';

const emptyToolRenderComponent: Component = {
  render: () => [],
  invalidate: () => undefined,
};

interface TattlerReceiveIdleProvider {
  isIdle(): boolean;
}

export type TattlerReceiveBatchSender = (
  message: TattlerPendingBatchCustomMessage,
  options: { readonly triggerTurn: true; readonly deliverAs: 'steer' },
) => void;

export function createTattlerReceiveDelivery(
  inbox: TattlerPendingInbox,
  idleProvider: TattlerReceiveIdleProvider,
  sendBatch: TattlerReceiveBatchSender,
) {
  let receiveRequested = false;

  return {
    request() {
      receiveRequested = true;
    },
    settle(aborted: boolean) {
      const requested = receiveRequested;
      receiveRequested = false;
      if (aborted && !requested) return;

      // Pi is idle here unless another extension started a new run. If it did, the
      // before_agent_start inbox hook picks up the batch instead.
      try {
        if (!idleProvider.isIdle()) return;
      } catch {
        return;
      }

      const drain = drainPendingInboxToBatch(inbox);
      if (!drain) return;

      try {
        sendBatch(drain.message, { triggerTurn: true, deliverAs: 'steer' });
        drain.markHandedToTurn();
      } catch {
        drain.release();
      }
    },
  };
}

export function registerTattlerReceiveTool(
  pi: Pick<ExtensionAPI, 'on' | 'registerTool' | 'sendMessage'>,
  inbox: TattlerPendingInbox,
  idleProvider: TattlerReceiveIdleProvider,
): void {
  const delivery = createTattlerReceiveDelivery(inbox, idleProvider, (message, options) =>
    pi.sendMessage(message, options),
  );

  pi.registerTool({
    name: 'tattler_receive',
    label: 'Receive Tattler Messages',
    exposure: 'deferred',
    description: 'Yield the current turn so pending Tattler/Chorus messages can be delivered as a batch.',
    promptSnippet: 'Cooperatively receive pending Tattler/Chorus messages when they may affect current work.',
    promptGuidelines: [
      'Call tattler_receive only when pending Tattler/Chorus messages may affect the current work; do not use it as an acknowledgement.',
      'Call tattler_receive by itself, not alongside other tools; it terminates the current turn so pending messages can be delivered cleanly.',
    ],
    parameters: Type.Object({}),
    executionMode: 'sequential',
    renderShell: 'self',
    renderCall: () => emptyToolRenderComponent,
    renderResult: () => emptyToolRenderComponent,
    async execute() {
      delivery.request();
      return {
        content: [{ type: 'text', text: '(pending Tattler messages will be delivered after this turn)' }],
        details: {},
        terminate: true,
      };
    },
  });

  // agent_settled fires once Pi will not continue automatically with a retry, compaction, or
  // follow-up. Deliver outstanding messages even if the model ignored the cue, because there
  // may not be another prompt. After a user abort, leave them for the next prompt unless asked.
  pi.on('agent_settled', ({ aborted }) => delivery.settle(aborted));
}
