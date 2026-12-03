import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isRecord } from '../../packages/core/src/utils.js';
import { drainPendingInboxToBatch, TATTLER_PENDING_BATCH_CUSTOM_TYPE, type TattlerPendingInbox } from './tattler-inbox';

interface TattlerPendingInboxHookOptions {
  onPendingInboxEmpty?(): void;
}

function createTattlerInboxTurn(inbox: TattlerPendingInbox, options: TattlerPendingInboxHookOptions) {
  const handedToTurnBatchIds = new Set<string>();

  function notifyIfEmpty(): void {
    if (inbox.counts().total === 0) {
      options.onPendingInboxEmpty?.();
    }
  }

  return {
    handToTurn() {
      const drain = drainPendingInboxToBatch(inbox);
      if (!drain) return;
      drain.markHandedToTurn();
      handedToTurnBatchIds.add(drain.batch.batchId);
      return drain.message;
    },
    markDelivered(batchId: string) {
      inbox.markBatchDelivered(batchId);
      handedToTurnBatchIds.delete(batchId);
      notifyIfEmpty();
    },
    releaseUndelivered() {
      for (const batchId of handedToTurnBatchIds) inbox.releaseBatch(batchId);
      handedToTurnBatchIds.clear();
      notifyIfEmpty();
    },
  };
}

export function registerTattlerPendingInboxHooks(
  pi: Pick<ExtensionAPI, 'on'>,
  inbox: TattlerPendingInbox,
  options: TattlerPendingInboxHookOptions = {},
): void {
  const turn = createTattlerInboxTurn(inbox, options);

  pi.on('before_agent_start', () => {
    const message = turn.handToTurn();
    if (message) return { message };
  });

  pi.on('message_end', ({ message }) => {
    if (message.role !== 'custom' || message.customType !== TATTLER_PENDING_BATCH_CUSTOM_TYPE) return;

    const details = message.details;
    if (isRecord(details) && details.kind === 'batch' && typeof details.batchId === 'string') {
      turn.markDelivered(details.batchId);
    }
  });

  pi.on('agent_end', turn.releaseUndelivered);
}
