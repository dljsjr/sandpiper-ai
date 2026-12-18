import { readdir } from 'node:fs/promises';
import { contentText } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { TattlerTransport } from 'pi-tattler';
import { createTattlerExtension } from 'pi-tattler';
import { requestOwnIdentity } from 'pi-tattler/tattler-pi-events';
import { buildMessage } from 'pi-tattler/tattler-protocol';
import { Type } from 'typebox';
import { expect, it, onTestFinished } from 'vitest';
import {
  createModelScript,
  createSandbox,
  type RecordedRequest,
  type ScriptStep,
  startProcess,
} from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';

const CUE_SOURCE = 'source_id="tattler-pending-inbox"';
const PEER_MESSAGE = 'hello from a peer';
const DELIVER_TOOL = 'deliver_peer_message';

async function deliverPeerMessageToSelf(
  pi: ExtensionAPI,
  sendAgentMessage: TattlerTransport['sendAgentMessage'],
): Promise<void> {
  const ownIdentity = await requestOwnIdentity(pi);
  await sendAgentMessage(
    ownIdentity,
    buildMessage('tattler.agent-message.v0', { message: PEER_MESSAGE, from: 'peer' }),
  );
}

const deliverViaTool =
  (send: TattlerTransport['sendAgentMessage']): ExtensionFactory =>
  (pi) => {
    pi.registerTool({
      name: DELIVER_TOOL,
      label: 'Deliver peer message',
      description: 'Test fixture: delivers a Tattler message to this session while it is busy.',
      parameters: Type.Object({}),
      async execute() {
        await deliverPeerMessageToSelf(pi, send);
        return { content: [{ type: 'text', text: 'delivered' }], details: {} };
      },
    });
  };

// This handler runs after Tattler drains its inbox, while Pi counts the starting run as busy.
const deliverDuringRunSetup =
  (send: TattlerTransport['sendAgentMessage']): ExtensionFactory =>
  (pi) => {
    let delivered = false;
    pi.on('before_agent_start', async () => {
      if (delivered) return;
      delivered = true;
      await deliverPeerMessageToSelf(pi, send);
    });
  };

function userText(request: RecordedRequest): string {
  return request.messages
    .flatMap((message) => (message.role === 'user' ? [contentText(message.content)] : []))
    .join('\n');
}

async function promptWithPeerDelivery(
  probe: (send: TattlerTransport['sendAgentMessage']) => ExtensionFactory,
  ...steps: ScriptStep[]
) {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const model = createModelScript(...steps);
  const { transport } = createTestTattlerTransport();
  const { host } = createTestHost();
  const proc = await startProcess(box, model, {
    extensions: [
      createTattlerExtension(host, box.runtimeDir, transport, { report: () => {} }),
      probe(transport.sendAgentMessage),
    ],
  });
  onTestFinished(() => proc.dispose());
  expect(await readdir(box.runtimeDir)).toContainEqual(expect.stringMatching(/\.sock$/));
  await proc.prompt('start');
  expect(proc.errors).toEqual([]);
  expect(proc.toolResults().every((result) => !result.isError)).toBe(true);
  return model.requests.map(userText);
}

it('cues the model in the same run when a peer message arrives mid-run, then delivers it when the run settles', async () => {
  const requests = await promptWithPeerDelivery(
    deliverViaTool,
    { toolCall: DELIVER_TOOL },
    { text: 'done' },
    { text: 'done' },
  );

  expect(requests).toHaveLength(3);
  expect(requests[0]).not.toContain(CUE_SOURCE);
  expect(requests[1]).toContain(CUE_SOURCE);
  expect(requests[1]).not.toContain(PEER_MESSAGE);
  expect(requests[2]).toContain(PEER_MESSAGE);
});

it('cues the model in the same run when a peer message arrives during run setup, then delivers it when the run settles', async () => {
  const requests = await promptWithPeerDelivery(deliverDuringRunSetup, { text: 'done' }, { text: 'done' });

  expect(requests).toHaveLength(2);
  expect(requests[0]).toContain(CUE_SOURCE);
  expect(requests[1]).toContain(PEER_MESSAGE);
});
