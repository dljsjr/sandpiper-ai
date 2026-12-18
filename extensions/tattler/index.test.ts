import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TattlerTransport } from 'pi-tattler';
import { createTattlerExtension } from 'pi-tattler';
import { createTattlerPendingAgentMessage } from 'pi-tattler/tattler-inbox';
import {
  type HasPiEventBus,
  requestListPeers,
  requestOwnIdentity,
  requestTattlerPendingMessageQueue,
} from 'pi-tattler/tattler-pi-events';
import {
  buildMessage,
  MAX_MESSAGE_BYTES,
  MAX_PROTOCOL_REQUEST_BYTES,
  TATTLER_ID_ENTRY_KEY,
} from 'pi-tattler/tattler-protocol';
import { expect, it, vi } from 'vitest';
import { createModelScript, type Sandbox } from '../../devtools/testing/session-harness.js';
import { createTestTattlerTransport } from '../../devtools/testing/tattler-transport.js';
import { createTestHost } from '../../devtools/testing/test-host.js';
import { createTestReporter } from '../../devtools/testing/test-reporter.js';
import { testSandbox, testSession } from '../../devtools/testing/test-session.js';

async function startTattler(options: {
  box: Sandbox;
  fixture?: ReturnType<typeof createTestTattlerTransport>;
  fake?: ReturnType<typeof createTestHost>;
  model?: ReturnType<typeof createModelScript>;
  transport?: TattlerTransport;
  name?: string;
  session?: 'new-file' | { open: string };
  tools?: string[];
}) {
  const {
    box,
    fixture = createTestTattlerTransport(),
    fake = createTestHost({ pid: 123, now: Date.now() }),
    name = 'agent',
    model = createModelScript(),
    session,
    tools,
    transport = fixture.transport,
  } = options;
  const { reporter, outcomes } = createTestReporter();
  let bus: HasPiEventBus | undefined;
  const proc = await testSession(box, model, {
    session,
    flags: { 'tattler-id': name },
    extensions: [
      createTattlerExtension(fake.host, box.runtimeDir, transport, reporter),
      (pi) => {
        bus = { events: pi.events };
      },
    ],
  });
  if (tools) proc.session.setActiveToolsByName(tools);
  const getBus = () => {
    if (!bus) throw new Error('Missing Tattler event bus');
    return bus;
  };
  return { proc, fake, fixture, getBus, ownIdentity: () => requestOwnIdentity(getBus()), outcomes };
}

it('registers its messaging tools as deferred', async () => {
  const { proc } = await startTattler({ box: await testSandbox() });
  for (const name of ['list_peers', 'send_peer_message', 'tattler_receive']) {
    expect(proc.session.getToolDefinition(name)?.exposure).toBe('deferred');
  }
});

it('lists another live peer, delivers to it by name and refuses a send to itself', async () => {
  const box = await testSandbox();
  const fixture = createTestTattlerTransport();
  const malformed = join(box.runtimeDir, 'broken.id');
  writeFileSync(malformed, '!');
  const peerModel = createModelScript({ text: 'received' });
  const peer = await startTattler({ box, fixture, name: 'peer', model: peerModel });
  const sender = await startTattler({
    box,
    fixture,
    tools: ['list_peers', 'send_peer_message'],
    model: createModelScript(
      { toolCall: 'list_peers' },
      { toolCall: 'send_peer_message', arguments: { id: 'peer', message: 'fixture message' } },
      { toolCall: 'send_peer_message', arguments: { id: 'agent', message: 'ignored' } },
      { text: 'done' },
    ),
  });
  await sender.proc.prompt('contact the peer');
  await peer.proc.session.waitForIdle();
  const peerIdentity = await peer.ownIdentity();
  expect(sender.proc.toolResults().map(({ isError }) => isError)).toEqual([false, false, true]);
  expect(sender.proc.toolResults()[0]?.result.details).toMatchObject({
    peerSockets: [expect.objectContaining({ name: 'peer', socketPath: peerIdentity.socketPath })],
    warnings: [{ domain: 'tattler', kind: 'identity-file-skipped', level: 'warning', path: malformed }],
  });
  expect(fixture.sent).toEqual([
    {
      peer: expect.objectContaining({ name: 'peer', socketPath: peerIdentity.socketPath }),
      message: expect.objectContaining({ message: 'fixture message', from: 'agent' }),
    },
  ]);
  expect(sender.proc.toolResults()[1]?.result.details).toMatchObject({
    messageIdAck: fixture.sent[0]?.message.id,
    warnings: [{ kind: 'identity-file-skipped', path: malformed }],
  });
  expect(sender.proc.toolResults()[2]?.result.details).toMatchObject({
    domain: 'tattler',
    kind: 'peer-unavailable',
    peerId: 'agent',
    warnings: [{ kind: 'identity-file-skipped', path: malformed }],
  });
  expect(peerModel.requests).toHaveLength(1);
});

it('reports a dispatch failure to the receiver and returns a tool error to the sender', async () => {
  const box = await testSandbox();
  const fixture = createTestTattlerTransport();
  const failure = new Error('fixture could not deliver');
  const receiver = await startTattler({
    box,
    fixture,
    name: 'receiver',
    transport: {
      ...fixture.transport,
      listen(path, runtime) {
        return fixture.transport.listen(path, {
          ...runtime,
          sendMessage() {
            throw failure;
          },
        });
      },
    },
  });
  const sender = await startTattler({
    box,
    fixture,
    tools: ['send_peer_message'],
    model: createModelScript(
      { toolCall: 'send_peer_message', arguments: { id: 'receiver', message: 'hello' } },
      { text: 'done' },
    ),
  });

  await sender.proc.prompt('contact the receiver');

  const messageId = fixture.sent[0]?.message.id;
  expect(typeof messageId).toBe('string');
  expect(sender.proc.toolResults()).toMatchObject([
    {
      toolName: 'send_peer_message',
      isError: true,
      result: { details: { domain: 'tattler', kind: 'send-failed', messageId } },
    },
  ]);
  expect(receiver.outcomes).toEqual([
    {
      domain: 'tattler',
      kind: 'dispatch-failed',
      level: 'error',
      messageId,
      cause: failure.message,
    },
  ]);
});

it('refuses invalid messages without probing any peers', async () => {
  const model = createModelScript(
    { toolCall: 'send_peer_message', arguments: { id: 'peer', message: '   ' } },
    { toolCall: 'send_peer_message', arguments: { id: 'peer', message: 'x'.repeat(MAX_MESSAGE_BYTES + 1) } },
    { toolCall: 'send_peer_message', arguments: { id: 'peer', message: '\\'.repeat(MAX_MESSAGE_BYTES) } },
    { text: 'done' },
  );
  const { proc, fixture } = await startTattler({ box: await testSandbox(), model, tools: ['send_peer_message'] });
  await proc.prompt('try invalid sends');
  expect(proc.toolResults().map(({ isError, result }) => ({ isError, details: result.details }))).toMatchObject([
    { isError: true, details: { domain: 'tattler', kind: 'empty-message' } },
    {
      isError: true,
      details: { domain: 'tattler', kind: 'message-too-large', bytes: MAX_MESSAGE_BYTES + 1, limit: MAX_MESSAGE_BYTES },
    },
    { isError: true, details: { domain: 'tattler', kind: 'frame-too-large', limit: MAX_PROTOCOL_REQUEST_BYTES } },
  ]);
  expect(fixture.probes).toEqual([]);
  expect(fixture.sent).toEqual([]);
});

it('keeps one endpoint and exit handler across reload, and none after shutdown', async () => {
  const box = await testSandbox();
  const { proc, fake, ownIdentity, fixture } = await startTattler({ box, name: 'chosen' });
  const original = await ownIdentity();
  expect(fake.exitHandlerCount).toBe(1);
  await proc.reload();
  expect(await ownIdentity()).toMatchObject({ name: original.name, socketPath: original.socketPath });
  expect(fake.exitHandlerCount).toBe(1);
  expect(fixture.starts).toEqual([original.socketPath, original.socketPath]);
  expect(fixture.closes).toEqual([original.socketPath]);
  await proc.dispose();
  expect(fake.exitHandlerCount).toBe(0);
  expect(existsSync(original.socketPath)).toBe(false);
  expect(existsSync(join(box.runtimeDir, 'chosen.id'))).toBe(false);
});

it('reopens the endpoint for /new and persists the same flag in the new session', async () => {
  const { proc, ownIdentity, fixture } = await startTattler({ box: await testSandbox(), name: 'chosen' });
  const original = await ownIdentity();
  const firstSessionId = proc.session.sessionManager.getSessionId();
  await proc.newSession();
  const next = await ownIdentity();
  expect(proc.session.sessionManager.getSessionId()).not.toBe(firstSessionId);
  expect(next.name).toBe('chosen');
  expect(proc.entries()).toContainEqual(expect.objectContaining({ customType: TATTLER_ID_ENTRY_KEY, data: 'chosen' }));
  expect(fixture.closes).toEqual([original.socketPath]);
  expect(fixture.starts).toEqual([original.socketPath, next.socketPath]);
});

it('keeps both endpoints independent when two factories claim the same name in one process', async () => {
  const box = await testSandbox();
  const live = await startTattler({ box, name: 'chosen' });
  const other = await startTattler({ box, fake: live.fake, fixture: live.fixture, name: 'chosen' });
  const owner = await live.ownIdentity();
  const fallback = await other.ownIdentity();
  expect(fallback.name).toBe(`session:${fallback.shortId}`);
  expect(other.outcomes).toEqual([
    { domain: 'tattler', kind: 'name-fallback', level: 'warning', name: 'chosen', fallback: fallback.name },
  ]);
  expect(JSON.parse(readFileSync(join(box.runtimeDir, 'chosen.id'), 'utf8'))).toMatchObject({
    socketPath: owner.socketPath,
  });
  expect(live.fake.exitHandlerCount).toBe(2);
  await live.proc.dispose();
  expect(other.fake.exitHandlerCount).toBe(1);
  expect(live.fixture.closes).toEqual([owner.socketPath]);
  await expect(live.fixture.transport.probeSocket(fallback.socketPath)).resolves.toBe('alive');
  expect(existsSync(fallback.socketPath)).toBe(true);
});

it('reports one unavailable outcome with all failed listen attempts', async () => {
  const box = await testSandbox();
  const fixture = createTestTattlerTransport();
  const listen = vi.fn<TattlerTransport['listen']>().mockRejectedValue(new Error('fixture bind failure'));
  const { proc, outcomes } = await startTattler({ box, fixture, transport: { ...fixture.transport, listen } });
  expect(listen.mock.calls.length).toBeGreaterThan(1);
  expect(outcomes).toEqual([
    {
      domain: 'tattler',
      kind: 'unavailable',
      level: 'error',
      attempts: listen.mock.calls.map(([socketPath]) => ({ socketPath, cause: 'fixture bind failure' })),
    },
  ]);
  expect(proc.session.getToolDefinition('send_peer_message')).toBeUndefined();
});

it.each([
  { failure: 'publishing the identity', cause: 'EISDIR' },
  { failure: 'reading the socket inode', cause: 'ENOENT' },
] as const)('rolls back startup if $failure fails after listen', async ({ failure, cause }) => {
  const box = await testSandbox();
  const fixture = createTestTattlerTransport();
  const identityFile = 'agent.id';
  if (failure === 'publishing the identity') mkdirSync(join(box.runtimeDir, identityFile));
  const { proc, fake, outcomes, getBus } = await startTattler({
    box,
    fixture,
    transport: {
      ...fixture.transport,
      async listen(path, runtime) {
        const listener = await fixture.transport.listen(path, runtime);
        if (failure === 'reading the socket inode') unlinkSync(path);
        return listener;
      },
    },
  });

  const [socketPath] = fixture.starts;
  if (!socketPath) throw new Error('The fixture did not listen');
  expect(fixture.starts).toEqual([socketPath]);
  await expect(fixture.transport.probeSocket(socketPath)).resolves.toBe('refused');
  expect(readdirSync(box.runtimeDir)).toEqual(failure === 'publishing the identity' ? [identityFile] : []);
  expect(fake.exitHandlerCount).toBe(0);
  expect(outcomes).toEqual([
    {
      domain: 'tattler',
      kind: 'unavailable',
      level: 'error',
      attempts: [{ socketPath, cause: expect.stringContaining(cause) }],
    },
  ]);
  for (const tool of ['list_peers', 'send_peer_message']) {
    expect(proc.session.getToolDefinition(tool)).toBeUndefined();
  }
  const message = createTattlerPendingAgentMessage(
    buildMessage('tattler.agent-message.v0', { from: 'peer', message: 'hi' }),
  );
  const bus = getBus();
  const request = { timeoutMs: 0 };
  await expect(requestListPeers(bus, request)).rejects.toMatchObject({ name: 'TimeoutError' });
  await expect(requestOwnIdentity(bus, request)).rejects.toMatchObject({ name: 'TimeoutError' });
  await expect(requestTattlerPendingMessageQueue(bus, message, request)).rejects.toBeInstanceOf(Error);
});

it('reports a failed endpoint repair through the active session context', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const box = await testSandbox();
    const fixture = createTestTattlerTransport();
    const listen = vi.fn(fixture.transport.listen);
    const { proc, ownIdentity, outcomes } = await startTattler({
      box,
      fixture,
      transport: { ...fixture.transport, listen },
    });
    const own = await ownIdentity();
    listen.mockRejectedValueOnce(new Error('fixture repair failure'));
    unlinkSync(own.socketPath);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(outcomes).toEqual([
        { domain: 'tattler', kind: 'endpoint-restore-failed', level: 'warning', cause: 'fixture repair failure' },
      ]),
    );
    await proc.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it('replaces a stale identity file but never removes it after a peer took ownership', async () => {
  const box = await testSandbox();
  const identityPath = join(box.runtimeDir, 'chosen.id');
  const previous = { socketPath: join(box.runtimeDir, 'gone.sock'), name: 'chosen', shortId: 'gone' };
  writeFileSync(identityPath, JSON.stringify(previous));
  const { proc, ownIdentity } = await startTattler({ box, name: 'chosen' });
  const own = await ownIdentity();
  expect(JSON.parse(readFileSync(identityPath, 'utf8'))).toMatchObject({ socketPath: own.socketPath });
  writeFileSync(identityPath, JSON.stringify(previous));
  await proc.dispose();
  expect(JSON.parse(readFileSync(identityPath, 'utf8'))).toEqual(previous);
});

it('restores its endpoint files if they are swept while the session is running', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const box = await testSandbox();
    const { proc, ownIdentity, fixture } = await startTattler({ box });
    const own = await ownIdentity();
    const idPath = join(box.runtimeDir, 'agent.id');
    unlinkSync(own.socketPath);
    unlinkSync(idPath);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(existsSync(idPath)).toBe(true));
    expect(existsSync(own.socketPath)).toBe(true);
    expect(fixture.starts).toEqual([own.socketPath, own.socketPath]);
    await proc.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['refused', 'unknown'] as const)(
  'takes over a previous socket path only when probing reports refused (%s)',
  async (result) => {
    const box = await testSandbox();
    const initial = await startTattler({ box, session: 'new-file', model: createModelScript({ text: 'saved' }) });
    await initial.proc.prompt('save the session');
    const saved = initial.proc.sessionFile();
    if (!saved) throw new Error('Session not saved');
    const identity = await initial.ownIdentity();
    await initial.proc.dispose();
    writeFileSync(identity.socketPath, 'placeholder');
    initial.fixture.probeResults.set(identity.socketPath, result);
    const next = await startTattler({ box, fixture: initial.fixture, session: { open: saved } });
    expect((await next.ownIdentity()).socketPath === identity.socketPath).toBe(result === 'refused');
  },
);
