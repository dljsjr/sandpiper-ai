// Tattler v0 validation spike.
// Intentionally single-file and not a stable API.
// Do not extend this into the v1 architecture without first extracting core/runtime boundaries.

import { unlinkSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { StringEnum } from '@earendil-works/pi-ai';
import type { CustomEntry, ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { Host } from '../../packages/core/src/host.js';
import { errorMessage, sessionShortIdGenerator } from '../../packages/core/src/utils.js';
import type { Reporter } from '../system/reporter.js';
import {
  identityFilePathFor,
  isIdentityFileHeldByLivePeer,
  listPeerSockets,
  removeIdentityFileIfOwn,
  sweepDeadEndpoints,
  writeIdentityFile,
} from './tattler-identity';
import { createTattlerPendingInbox, TATTLER_PENDING_INBOX_ENTRY_KEY } from './tattler-inbox';
import { registerTattlerPendingInboxHooks } from './tattler-inbox-hooks';
import { createTattlerPendingInboxSnapshot, restoreTattlerPendingInboxFromSession } from './tattler-inbox-persistence';
import { registerTattlerPendingBatchRenderer } from './tattler-inbox-renderer';
import type { TattlerListener, TattlerTransport } from './tattler-ipc';
import { renderTattlerOutcome, type TattlerOutcome } from './tattler-outcome.js';
import { createTattlerPendingInboxNotifier, trackAgentRun } from './tattler-pending-cue';
import { onListPeersRequest, onOwnIdentityRequest, onTattlerPendingMessageQueueRequest } from './tattler-pi-events';
import {
  buildMessage,
  MAX_MESSAGE_BYTES,
  MAX_PROTOCOL_REQUEST_BYTES,
  type MessageProps,
  type SendAgentMessageResult,
  serializeToJsonl,
  stripProtocolFrame,
  TATTLER_ID_ENTRY_KEY,
  type TattlerAgentMessageV0,
  type TattlerIdentityV0,
} from './tattler-protocol';
import { registerTattlerReceiveTool } from './tattler-receive';

// Another session's sweep can remove a long-suspended session's files, since its socket may refuse
// connections while its backlog is full. Checking once a second restores them when it runs again.
const ENDPOINT_WATCH_INTERVAL_MS = 1_000;

interface OwnEndpoint {
  readonly socketPath: string;
  identityFile?: string;
}

// A session waits this long before treating another session's refused socket as dead, so it never
// removes one that is between bind and listen.
const DEAD_ENDPOINT_MIN_AGE_MS = 10_000;

//#region Pi API Integration
// ============================================================================
// Begin Pi API Integration
// ============================================================================
const TATTLER_ROUTING_PROMPT_GUIDELINE =
  'Use send_peer_message directly when you know the recipient name, shortId, or socket path; use list_peers only when routing is unknown.';

function registerListPeersTool(
  tattlerRuntimeDir: string,
  ownIdentity: TattlerIdentityV0,
  pi: ExtensionAPI,
  { probeSocket }: Pick<TattlerTransport, 'probeSocket'>,
) {
  pi.registerTool({
    name: 'list_peers',
    label: 'List Peers',
    exposure: 'deferred',
    promptSnippet:
      'Lists routing information for other Tattler participants with active endpoints for Tattler messages',
    promptGuidelines: [TATTLER_ROUTING_PROMPT_GUIDELINE],
    description: 'List other agent peers with live sockets, which means they are candidates for receiving messages',
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const { peers: peerSockets, warnings } = await listPeerSockets(tattlerRuntimeDir, ownIdentity, probeSocket);
      const thisSession = `This session: ${ownIdentity.name} [shortId: ${ownIdentity.shortId}]`;
      const list =
        peerSockets.length === 0
          ? 'No active peers available'
          : `Peers:\n${peerSockets.map((peer) => `- ${peer.name}         [shortId: ${peer.shortId}]`).join('\n')}`;
      return {
        content: [{ type: 'text', text: [thisSession, list, ...warnings.map(renderTattlerOutcome)].join('\n') }],
        details: {
          ...(peerSockets.length === 0 ? { peers: [] } : { peerSockets }),
          ...(warnings.length === 0 ? {} : { warnings }),
        },
      };
    },
  });
}

// v0 dogfood shortcut: every identity property is routable so identity-shape
// changes automatically show up in the tool schema. The production agent
// directory should define an explicit, versioned routing surface.
const __IdentityTemplate: MessageProps<'tattler.identity.v0', TattlerIdentityV0> = stripProtocolFrame(
  buildMessage('tattler.identity.v0', {
    name: '',
    socketPath: '',
    shortId: '',
  }),
);

const TattlerAddressType = StringEnum(Object.keys(__IdentityTemplate), {
  description:
    'Tag indicating how to use the provided `id` to route the message to its desired recipient. Defaults to `name`',
  default: 'name',
});

function registerSendMessageTool(
  tattlerRuntimeDir: string,
  ownIdentity: TattlerIdentityV0,
  pi: ExtensionAPI,
  { probeSocket, sendAgentMessage }: Pick<TattlerTransport, 'probeSocket' | 'sendAgentMessage'>,
) {
  pi.registerTool({
    name: 'send_peer_message',
    label: 'Send Peer Message',
    exposure: 'deferred',
    description: 'Send a message to a live/active peer',
    promptSnippet:
      'Send a message to another Tattler participant. Use `addressType` to control how the `id` property should be interpreted',
    promptGuidelines: [TATTLER_ROUTING_PROMPT_GUIDELINE],
    parameters: Type.Object({
      addressType: Type.Optional(TattlerAddressType),
      id: Type.String({ description: 'Target Peer ID (generalized by address type)' }),
      message: Type.String({
        description: `The authored message to send to the peer, written as your own response prose and limited to ${MAX_MESSAGE_BYTES} bytes`,
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      if (params.message.trim() === '') {
        return sendFailure({ domain: 'tattler', kind: 'empty-message', level: 'error' });
      }
      const messageLength = Buffer.byteLength(params.message, 'utf8');
      if (messageLength > MAX_MESSAGE_BYTES) {
        return sendFailure({
          domain: 'tattler',
          kind: 'message-too-large',
          level: 'error',
          bytes: messageLength,
          limit: MAX_MESSAGE_BYTES,
        });
      }

      // TODO(TAT-7) shortId is a local session locator, not a stable agent identity. Useful for v0, replace it
      // with stable agent identity once the agent directory is implemented
      const message: TattlerAgentMessageV0 = buildMessage('tattler.agent-message.v0', {
        message: params.message,
        from: ownIdentity.name,
      });
      // JSON encoding doubles quotes, backslashes, and newlines, so a message within its own limit
      // can still produce a frame the peer rejects with an uncorrelated error.
      const frameLength = Buffer.byteLength(serializeToJsonl(message), 'utf8');
      if (frameLength > MAX_PROTOCOL_REQUEST_BYTES) {
        return sendFailure({
          domain: 'tattler',
          kind: 'frame-too-large',
          level: 'error',
          bytes: frameLength,
          limit: MAX_PROTOCOL_REQUEST_BYTES,
        });
      }

      const addressType = (params.addressType || 'name') as keyof TattlerIdentityV0;
      // TODO: don't probe for live sockets every single time we send a message; this could add significant latency.
      // fine for initial dogfooding though.
      const { peers, warnings } = await listPeerSockets(tattlerRuntimeDir, ownIdentity, probeSocket);
      const peer = peers.find((peer) => Object.hasOwn(peer, addressType) && peer[addressType] === params.id);
      if (!peer) {
        return sendFailure(
          { domain: 'tattler', kind: 'peer-unavailable', level: 'error', peerId: params.id },
          warnings,
        );
      }

      try {
        const sendResult: SendAgentMessageResult = await sendAgentMessage(peer, message);
        const deliveredText = `Message ${sendResult.messageIdAck} delivered to ${peer.name}. This confirms delivery only; any reply from ${peer.name} arrives as a separate message.`;
        return {
          content: [{ type: 'text', text: [deliveredText, ...warnings.map(renderTattlerOutcome)].join('\n') }],
          details: { ...sendResult, ...(warnings.length === 0 ? {} : { warnings }) },
        };
      } catch (sendErr) {
        return sendFailure(
          { domain: 'tattler', kind: 'send-failed', level: 'error', messageId: message.id, cause: String(sendErr) },
          warnings,
        );
      }
    },
  });
}

function sendFailure(
  outcome: Extract<TattlerOutcome, { level: 'error' }>,
  warnings: readonly Extract<TattlerOutcome, { kind: 'identity-file-skipped' }>[] = [],
) {
  return {
    content: [{ type: 'text' as const, text: [outcome, ...warnings].map(renderTattlerOutcome).join('\n') }],
    details: { ...outcome, ...(warnings.length === 0 ? {} : { warnings }) },
    isError: true,
  };
}
//#endregion

//#region Extension Factory
// ============================================================================
// Extension Factory
// ============================================================================
export function createTattlerExtension(
  host: Pick<Host, 'onExit' | 'now' | 'pid'>,
  tattlerRuntimeDir: string,
  transport: TattlerTransport,
  reporter: Reporter,
): ExtensionFactory {
  let server: TattlerListener | undefined;
  let ownEndpoint: OwnEndpoint | undefined;
  let stopRemovingEndpointOnExit: (() => void) | undefined;
  let stopEndpointWatch: (() => void) | undefined;
  let eventResponderUnsubscribers: Array<() => void> = [];
  const { probeSocket } = transport;

  // Pi can call process.exit without session_shutdown; the process exit hook must remove the socket synchronously.
  function removeEndpointOnExit(endpoint: OwnEndpoint): void {
    stopRemovingEndpointOnExit?.();
    stopRemovingEndpointOnExit = host.onExit(() => {
      try {
        unlinkSync(endpoint.socketPath);
      } catch {}
      if (endpoint.identityFile) removeIdentityFileIfOwn(endpoint.identityFile, endpoint.socketPath);
    });
  }

  function clearEventResponders(): void {
    for (const unsubscribe of eventResponderUnsubscribers.splice(0)) unsubscribe();
  }

  return function register(pi: ExtensionAPI) {
    const pendingInbox = createTattlerPendingInbox();
    let activeContext: ExtensionContext | undefined;
    const pendingInboxNotifier = createTattlerPendingInboxNotifier(
      pi,
      () => pendingInbox.counts().total,
      trackAgentRun(pi),
    );
    registerTattlerPendingInboxHooks(pi, pendingInbox, {
      onPendingInboxEmpty: pendingInboxNotifier.reset,
    });
    registerTattlerPendingBatchRenderer(pi);
    registerTattlerReceiveTool(pi, pendingInbox, { isIdle: () => activeContext?.isIdle() ?? true });
    const persistPendingInboxSnapshot = (): void => {
      pi.appendEntry(TATTLER_PENDING_INBOX_ENTRY_KEY, createTattlerPendingInboxSnapshot(pendingInbox));
    };
    const notifyPendingInbox = pendingInboxNotifier.notify;

    let ownIdentity: TattlerIdentityV0;

    pi.registerFlag('tattler-id', {
      description: `Use the given string for this session's Tattler ID instead of \`session:<shortUuid>\`.
The ID is persisted in the non-transcript session store via \`appendEntry\`. This flag is ignored if \`--resume\`
is used to resume an existing session.
      `,
      type: 'string',
    });

    const listenOn = (socketPath: string): Promise<TattlerListener> =>
      transport.listen(socketPath, {
        events: pi.events,
        sendMessage: pi.sendMessage.bind(pi),
        pendingInbox,
        isIdle: () => activeContext?.isIdle() ?? true,
        persistPendingInboxSnapshot,
        notifyPendingInbox,
        reportDispatchFailure(outcome) {
          if (activeContext) reporter.report(activeContext, outcome);
        },
      });

    // Restores the identity file if it is missing, and listens again if the socket file is gone. A
    // socket file that is there but is not ours is left alone.
    const watchEndpoint = (endpoint: OwnEndpoint, socketInode: number): void => {
      stopEndpointWatch?.();
      let checking = false;
      let inode = socketInode;
      const check = async () => {
        const identityFile = endpoint.identityFile;
        if (checking || ownEndpoint !== endpoint || !identityFile) return;
        checking = true;
        try {
          const socketStat = await stat(endpoint.socketPath, { throwIfNoEntry: false });
          if (socketStat === undefined) {
            // Close the old server first: closing it can unlink the path, which by then would be the
            // new socket's.
            const previous = server;
            server = undefined;
            if (previous) await previous.close();
            const restored = await listenOn(endpoint.socketPath);
            if (ownEndpoint !== endpoint) {
              // The session shut down while this check ran.
              await restored.close();
              await unlink(endpoint.socketPath).catch(() => {});
              return;
            }
            server = restored;
            inode = (await stat(endpoint.socketPath)).ino;
          } else if (socketStat.ino !== inode) {
            return;
          }
          if ((await stat(identityFile, { throwIfNoEntry: false })) === undefined) {
            await writeIdentityFile(identityFile, ownIdentity, host);
          }
        } catch (watchErr) {
          if (activeContext && ownEndpoint === endpoint) {
            reporter.report(activeContext, {
              domain: 'tattler',
              kind: 'endpoint-restore-failed',
              level: 'warning',
              cause: errorMessage(watchErr),
            });
          }
        } finally {
          checking = false;
        }
      };
      const timer = setInterval(() => void check(), ENDPOINT_WATCH_INTERVAL_MS);
      timer.unref();
      stopEndpointWatch = () => {
        clearInterval(timer);
        stopEndpointWatch = undefined;
      };
    };

    pi.on('session_start', async (evt, ctx) => {
      clearEventResponders();
      pendingInbox.clear();
      pendingInboxNotifier.reset();
      restoreTattlerPendingInboxFromSession(pendingInbox, ctx.sessionManager.getEntries());
      activeContext = ctx;

      const sessionUuid = ctx.sessionManager.getSessionId();
      const existingTattlerId = ctx.sessionManager
        .getEntries()
        .toReversed()
        .find(
          (entry) =>
            entry.type === 'custom' && entry.customType === TATTLER_ID_ENTRY_KEY && typeof entry.data === 'string',
        );

      const flagTattlerId =
        (evt.reason === 'startup' || evt.reason === 'new') && !existingTattlerId
          ? (pi.getFlag('tattler-id') as string)
          : undefined;

      const tattlerIdOverride =
        existingTattlerId && existingTattlerId.type === 'custom'
          ? (existingTattlerId as CustomEntry<string>).data
          : flagTattlerId;

      const attempts: Array<{ socketPath: string; cause: string }> = [];
      for (const shortId of sessionShortIdGenerator(sessionUuid)) {
        const socketPath = normalize(join(tattlerRuntimeDir, `${shortId}.sock`));
        // A socket file that refuses connections is dead: unlink it and reuse the path. Anything
        // else, including a socket too busy to answer, may be a live session, so grow the number of
        // shortIdSections and try again. This is functionally equivalent to checking for UUID
        // collision.
        if (await stat(socketPath, { throwIfNoEntry: false })) {
          if ((await probeSocket(socketPath)) !== 'refused') {
            continue;
          }
          await unlink(socketPath);
        }

        try {
          server = await listenOn(socketPath);
          ownIdentity = buildMessage('tattler.identity.v0', {
            name: tattlerIdOverride ? tattlerIdOverride : `session:${shortId}`,
            shortId: shortId,
            socketPath,
          });
          if (existingTattlerId === undefined) {
            pi.appendEntry(TATTLER_ID_ENTRY_KEY, ownIdentity.name);
          }
          break;
        } catch (netErr) {
          attempts.push({ socketPath, cause: errorMessage(netErr) });
        }
      }

      if (!server) {
        reporter.report(ctx, { domain: 'tattler', kind: 'unavailable', level: 'error', attempts });
        return;
      }
      const endpoint: OwnEndpoint = { socketPath: ownIdentity.socketPath };
      removeEndpointOnExit(endpoint);
      // A SIGKILLed session leaves its socket and identity file; clear those without delaying startup.
      void sweepDeadEndpoints(tattlerRuntimeDir, {
        minAgeMs: DEAD_ENDPOINT_MIN_AGE_MS,
        now: host.now,
        probeSocket,
      }).catch(() => {});

      // A live peer keeps its name: two sessions with one name would share one identity file. The
      // chosen name stays stored, so a later start takes it once it is free. On /reload the existing
      // file names our own socket and is replaced.
      let identityFile = identityFilePathFor(tattlerRuntimeDir, ownIdentity.name);
      if (
        identityFile === undefined ||
        (await isIdentityFileHeldByLivePeer(identityFile, ownIdentity.socketPath, probeSocket))
      ) {
        const defaultName = `session:${ownIdentity.shortId}`;
        reporter.report(ctx, {
          domain: 'tattler',
          kind: 'name-fallback',
          level: 'warning',
          name: ownIdentity.name,
          fallback: defaultName,
        });
        ownIdentity = buildMessage('tattler.identity.v0', {
          name: defaultName,
          shortId: ownIdentity.shortId,
          socketPath: ownIdentity.socketPath,
        });
        identityFile = identityFilePathFor(tattlerRuntimeDir, defaultName) as string;
      }
      await writeIdentityFile(identityFile, ownIdentity, host);
      endpoint.identityFile = identityFile;
      ownEndpoint = endpoint;
      watchEndpoint(endpoint, (await stat(endpoint.socketPath)).ino);

      eventResponderUnsubscribers = [
        onListPeersRequest(pi, async () => (await listPeerSockets(tattlerRuntimeDir, ownIdentity, probeSocket)).peers),
        onOwnIdentityRequest(pi, () => ownIdentity),
        onTattlerPendingMessageQueueRequest(pi, (message) => {
          if (activeContext?.isIdle() !== false) {
            return { queued: false };
          }

          const wasEmpty = pendingInbox.counts().total === 0;
          const enqueueResult = pendingInbox.enqueue(message);
          if (enqueueResult.accepted) {
            persistPendingInboxSnapshot();
            if (wasEmpty) {
              notifyPendingInbox();
            }
          }

          return { queued: true, ...enqueueResult };
        }),
      ];
      registerListPeersTool(tattlerRuntimeDir, ownIdentity, pi, transport);
      registerSendMessageTool(tattlerRuntimeDir, ownIdentity, pi, transport);
    });

    pi.on('session_shutdown', async (_evt, _ctx) => {
      clearEventResponders();
      pendingInbox.clear();
      pendingInboxNotifier.reset();
      activeContext = undefined;
      stopEndpointWatch?.();
      stopRemovingEndpointOnExit?.();
      stopRemovingEndpointOnExit = undefined;
      const endpoint = ownEndpoint;
      ownEndpoint = undefined;
      if (endpoint?.identityFile) removeIdentityFileIfOwn(endpoint.identityFile, endpoint.socketPath);
      if (server) {
        const closingServer = server;
        server = undefined;
        // node doesn't unlink the UDS file on close, and close() itself doesn't settle
        // synchronously — /reload reuses this exact socketPath (same session UUID), so
        // await the close and remove the file now instead of leaving the next
        // session_start's isSocketAlive probe to race against it. The close is
        // connection-destroying and timeboxed: a lingering peer connection would
        // otherwise hold close()'s callback hostage and hang the whole pi exit.
        await closingServer.close();
        const socketPath = ownIdentity?.socketPath;
        if (socketPath && (await stat(socketPath, { throwIfNoEntry: false }))) {
          await unlink(socketPath);
        }
      }
    });
  };
}
//#endregion
