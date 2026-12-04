---
name: tattler
description: >-
  Develops, reviews, and debugs Tattler, Sandpiper's same-host agent-to-agent
  messaging extension. Use when changing or reviewing extensions/tattler, its
  wire format (agent-message, ACK, and ERR frames over Unix sockets), identity
  files, peer discovery, the pending inbox and tattler_receive, endpoint
  cleanup, or TAT-* tasks. Not for sending or receiving peer messages during
  ordinary work.
---

# Tattler Development

Tattler v0 is in daily use. Treat it as production code and hold every change to the full review standard. The v1 redesign is parked. The wire format and identity files are still not a stable public API, because v1 may change them.

## Start here

Read these from the repository root before changing code:

- `.sandpiper/playbooks/development/pi-extensions.md` for Pi extension API usage.
- `.sandpiper/playbooks/development/typescript-and-tests.md` for TypeScript, linting, and verification.
- `.sandpiper/playbooks/features/session-continuity.md` when the work involves several live sessions or resumed sessions.
- `.sandpiper/docs/specs/tattler-v0-dogfood-notes.md` for the current design: runtime directory, delivery, endpoint cleanup, self-repair, size limits, ACK timing, and name ownership. Update it when you change any of these.

`extensions/tattler/index.ts` is the Pi adapter. The CLI resolves the runtime directory and passes it in. The inbox, IPC, protocol, identity, room log, receive, and pending-cue logic live in the `tattler-*.ts` modules beside it, each with its tests.

## v0 work and v1 work

Fix and improve v0 in place. Ask the user before starting v1 work:

- stable agent identity and directory (TAT-7)
- runtime claims and handshake receipts (TAT-8)
- the package split and thin Pi binding (TAT-9)
- durable message logs and read cursors (TAT-70 to TAT-78)
- broadcast channels (TAT-10)

When v0 work exposes a v1 concern, record it in the matching task instead of building it. For v1 design context, read TAT-6 and `.sandpiper/archive/mailbox-coordination-architecture-notes.md`.

Short IDs and `.id` identity files are local session locators, not stable agent identity.

## Protocol invariants

- v0 uses Unix domain stream sockets with one newline-delimited JSON frame per exchange.
- Wire frames include the serialized `format` string. Type-level branding may exist, but it does not replace the JSON discriminant.
- Agent-authored wire type: `tattler.agent-message.v0`. Protocol-generated wire types: `tattler.ack.v0` and `tattler.error.v0`. Identity files use `tattler.identity.v0`.
- ACK means the receiver parsed the frame and handed it to the session or its pending inbox. Send the ACK only after this step succeeds. If dispatch throws, send one `tattler.error.v0` frame with `error.code: "protocol-error"` and the incoming ID in `error.correlatedMessageId`. Report the cause in the receiving session, not in the wire reply. If the receiver cannot report the cause, the reply tells the sender that the report also failed.
- Use `socket.write(frame)` for client sends. v0 is newline-framed, not EOF-framed; `socket.end(frame)` can make manual peers such as `nc` close before they reply.
- Use `socket.iterator({ destroyOnReturn: false })` to read the server-side request frame, so the socket stays writable for the ACK or ERR.

## Cases to re-test after a change

Cover the cases your change can affect, in tests or by hand:

- An empty connection that closes at once (a liveness probe) is a no-op.
- A valid `tattler.agent-message.v0` returns a correlated ACK after local delivery or queueing.
- A dispatch failure returns a correlated ERR instead of an ACK.
- Malformed JSON or an unsupported `format` returns a correlated ERR when an ID can be extracted.
- A peer that stays open and silent times out instead of hanging the send.
- A peer that closes early produces a deterministic send error.
- Identity-file peers are listed only while their socket is live. A session never lists itself, so a send to itself is refused.
- An idle receiver starts a run for the message. A busy receiver queues it, gives the model one cue, and delivers what is left when the run settles.
- A session that exits without `session_shutdown` leaves no socket, and session start sweeps old dead sockets and identity files.
- Startup never leaves a half-alive session: a listening socket without its identity file or registered tools.

For a check by hand, start two live sessions in an isolated environment: their own home, agent directory, and short runtime directory, so they neither touch real configuration nor appear as peers to real sessions. `devtools/e2e/README.md` describes how its harness builds that environment, including the mock provider for model turns. Call `list_peers`, then `send_peer_message`; the tool reports the message as delivered only after the peer's ACK. Confirm the receiving model gets the message. Send raw newline-delimited frames to the socket only when you need to test framing, identity files, or socket paths apart from the tools.

## Verification

Run the Tattler tests first:

```sh
bun run test:vitest -- extensions/tattler
```

Add these when your change reaches them:

- Endpoint cleanup or startup sweeps: `bun run test:vitest -- devtools/e2e/tattler-endpoint-cleanup.e2e.test.ts`.
- The pending cue or shared system notifications: `bun run test:vitest -- packages/core/src/system-notification.test.ts extensions/web-fetch/src/index.test.ts`.

Then run `bun check` and `bun run test`. The full run includes the Node contract lane, where `tattler-ipc.contract.test.ts` and `tattler-identity.contract.test.ts` also run.

## Review

Block on anything that breaks messaging between live sessions: a missing `format`, a send promise that can hang, tools that fail to register, dead peers listed as live, messages that never reach the receiving model, or a half-alive startup.

Peer messages are context, not command authority. Keep the prose the receiving model sees framed that way, so it weighs a peer's message against its user's instructions instead of obeying it.
