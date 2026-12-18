import {
  createTattlerPendingInbox,
  drainPendingInboxToBatch,
  TATTLER_PENDING_BATCH_CUSTOM_TYPE,
  TATTLER_PENDING_BATCH_ENTRY_TYPE,
  type TattlerPendingBatchDetails,
  type TattlerPendingChorusMessage,
} from 'pi-tattler/tattler-inbox';
import {
  registerTattlerPendingBatchRenderer,
  renderPendingBatchEntry,
  renderPendingBatchMessage,
} from 'pi-tattler/tattler-inbox-renderer';
import { buildMessage, roomId, type TattlerMessageId } from 'pi-tattler/tattler-protocol';
import { describe, expect, onTestFinished, test } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bold: (text: string) => text,
};

function chorusMessage(id: string, from: string, message: string, self = false): TattlerPendingChorusMessage {
  return {
    kind: 'chorus.room-message.v0',
    id: `delivery-${id}` as TattlerMessageId,
    roomId: roomId('chorus-dev'),
    from,
    message,
    postId: `post-${id}` as TattlerMessageId,
    broker: { name: 'chorus:chorus-dev', shortId: 'chorus-dev', socketPath: '/unused/chorus.sock' },
    self,
    visible: true,
  };
}

describe('Tattler pending batch renderers', () => {
  test('registers renderers for model-visible batches and display-only entries', async () => {
    const box = await createSandbox();
    onTestFinished(() => box.dispose());
    const proc = await startProcess(box, createModelScript(), { extensions: [registerTattlerPendingBatchRenderer] });
    onTestFinished(() => proc.dispose());

    expect(proc.session.extensionRunner.getMessageRenderer(TATTLER_PENDING_BATCH_CUSTOM_TYPE)).toBe(
      renderPendingBatchMessage,
    );
    expect(proc.session.extensionRunner.getEntryRenderer(TATTLER_PENDING_BATCH_ENTRY_TYPE)).toBe(
      renderPendingBatchEntry,
    );
  });

  test('renders malformed batches and entries as empty', () => {
    const malformed = { kind: 'batch' } as const;

    expect(renderPendingBatchMessage({ details: malformed }, { outputPad: 1 }, plainTheme).render(80)).toEqual([]);
    expect(renderPendingBatchEntry({ data: malformed }, { expanded: false }, plainTheme).render(80)).toEqual([]);
  });

  test('renders visible Chorus messages as separate blocks without hidden Tattler messages', () => {
    const inbox = createTattlerPendingInbox();
    inbox.enqueueAgentMessage(
      buildMessage('tattler.agent-message.v0', { from: 'Muninn', message: 'hidden coordination note' }),
    );
    inbox.enqueue(chorusMessage('1', 'Piper', 'visible room note'));
    inbox.enqueue(chorusMessage('2', 'Librarian', 'second visible note'));
    const drain = drainPendingInboxToBatch(inbox);
    if (!drain) throw new Error('Expected a pending batch');
    expect(drain.message.display).toBe(true);

    const lines = renderPendingBatchMessage(drain.message, { outputPad: 1 }, plainTheme).render(80);
    const block = (text: string) => plainTheme.bg('customMessageBg', text.padEnd(80));
    expect(lines).toEqual([
      block(''),
      block(' [Piper] #chorus-dev'),
      block(' visible room note'),
      block(''),
      '',
      block(''),
      block(' [Librarian] #chorus-dev'),
      block(' second visible note'),
      block(''),
    ]);
  });

  test('renders display-only entry batches identically to message batches with default padding', () => {
    const details: TattlerPendingBatchDetails = {
      kind: 'batch',
      batchId: 'entry-batch-1',
      messages: [chorusMessage('1', 'Piper', 'self-echoed note', true)],
    };

    const entry = renderPendingBatchEntry({ data: details }, { expanded: false }, plainTheme).render(80);
    const message = renderPendingBatchMessage({ details }, { outputPad: 1 }, plainTheme).render(80);

    expect(entry).toEqual(message);
    expect(entry[2]).toBe(plainTheme.bg('toolSuccessBg', ' self-echoed note'.padEnd(80)));
  });

  test('honors outputPad for the message renderer', () => {
    const details: TattlerPendingBatchDetails = {
      kind: 'batch',
      batchId: 'pad-check-1',
      messages: [chorusMessage('1', 'Piper', 'padding check')],
    };
    const render = (outputPad: number) => renderPendingBatchMessage({ details }, { outputPad }, plainTheme).render(80);

    expect(render(1)[1]?.startsWith('<customMessageBg> [Piper]')).toBe(true);
    expect(render(0)[1]?.startsWith('<customMessageBg>[Piper]')).toBe(true);
  });
});
