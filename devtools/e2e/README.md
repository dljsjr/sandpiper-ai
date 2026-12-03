# Headless CLI and RPC End-to-End Tests

The end-to-end lane: tests that start real `pi` or `sandpiper` processes. Use this lane only for behavior that a real process alone shows, such as flag parsing, exit status, environment inheritance, and cleanup at process exit. Test everything else in the unit lane, through fakes and real Pi sessions in the test process. [Testing](../../docs/dev/testing.md) describes the lanes, and the test-suite overhaul plan (`.sandpiper/docs/specs/test-suite-overhaul/`) moves most of these files to the unit lane.

Read the
[postmortem](#postmortem-the-incident-and-the-network-deny-guard-that-was-built-then-torn-down)
below before touching isolation code here. The original design record, with its grounding
against Pi 0.84.0, is archived at
[`.sandpiper/archive/agent-249-headless-cli-integration-harness-design.md`](../../.sandpiper/archive/agent-249-headless-cli-integration-harness-design.md).

## Isolation-by-construction

Every test spawns `pi`/`sandpiper` through [`harness.ts`](./harness.ts)'s `prepareIsolatedSpawn()`
— no test file constructs its own `child_process` call. That single choke point guarantees, for
every spawn:

- A fresh temp agent dir, set under **both** `SANDPIPER_CODING_AGENT_DIR` and
  `PI_CODING_AGENT_DIR`. This is the actual fix for the incident described below — see the
  postmortem for why only one of these two names being set is a real, previously-hit failure
  mode, not theoretical.
- `HOME` points at the temporary agent directory, so external user skills cannot load from the real home directory. `TMPDIR`, `TMP`, and `TEMP` point at a separate private directory.
- `XDG_RUNTIME_DIR` points at a fresh directory under `/tmp`, so a spawned Sandpiper's Tattler socket and identity file stay out of the user's real Tattler network. It sits directly under `/tmp` because macOS caps Unix socket paths near 104 bytes and its `tmpdir()` is already long. `cleanup` removes it.
- `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` neutralized and `JJ_CONFIG` pointed at
  `devtools/test-fixtures/jj-test-config.toml`. Each spawn sets these paths directly so the
  isolation also holds when a caller runs outside the root Vitest command.
- `--offline` prevents startup network calls. The driver does not load Bun preloads. Tests of network behavior use a fake Host or a contract fixture.
- The bundled [`mock-provider.ts`](./mock-provider.ts) extension always loaded, and
  `--provider`/`--model` pinned to it by default (overridable — the config-isolation canary
  deliberately omits the pin to reproduce the incident's exact shape).

Two entry modes: `entry: 'pi'` bypasses Sandpiper's own extension manifest entirely (true
single/combinatoric-extension isolation, `--no-extensions -e <path>` against the raw installed
`pi` binary); `entry: 'sandpiper'` runs Sandpiper's normal bundle on top of whatever extra
extensions a test adds.

Optional per-spawn `settingsJson` (AGENT-253): written as `<agentDir>/settings.json` before the
process starts, in the same fresh isolated agent dir as everything else — never the real one.
Primary use so far: pi's default `compaction.keepRecentTokens` (20000) means a realistically
sized scripted test conversation never has anything old enough for manual `compact` to do
anything, so the compaction coverage tests lower it to make compaction reachable without an
unreasonably large scripted conversation.

## Identity flag

`identity-resume.e2e.test.ts` checks that `--identity` reaches the first model request through the real CLI. The [in-process identity suite](../../extensions/system/identity-resume.test.ts) covers the session lifecycle and print replies.

## GitHub identity

[`github-identity.e2e.test.ts`](./github-identity.e2e.test.ts) checks that a real child CLI removes inherited exports before it loads extensions. The [session tests](../../extensions/github/lifecycle.test.ts) cover credential changes, resume, and the prompt. The [Git contract](../../extensions/github/vcs.contract.test.ts) and [signed push contract](../../extensions/github/signed-push.contract.test.ts) use real repositories and configuration.

## Drivers

- [`print-mode-driver.ts`](./print-mode-driver.ts) — one-shot `-p` prompts, synchronous
  stdout/stderr/exit-code capture. Handles the AGENT-248 print-mode landmines by construction
  (stdin `'ignore'` so `readPipedStdin()` sees immediate EOF, provider/model pinned by default
  so model resolution doesn't fall through to a missing-key exit unintentionally).
- [`rpc-driver.ts`](./rpc-driver.ts) — `--mode rpc` sessions for multi-turn/streaming assertions.
  Splits stdout strictly on `\n` (per `docs/rpc.md`'s own warning that Node's `readline` is not
  protocol-compliant here), buffers `message_update` text deltas by `contentIndex`, and treats
  `message_end.message` as authoritative — never the buffered deltas alone. Tests assert a
  tool's behavior on the `tool_execution_end` event, which carries the tool's actual result and
  error flag, rather than on the assistant's tool-call deltas, which carry only the call.

The mock provider registers with `pi.registerProvider()` and its own `streamSimple`, so the
provider owns the whole event stream and Pi never builds an HTTP client for it.

## Postmortem: the incident, and the network-deny guard that was built then torn down

A keyless, unpinned live smoke test during grounding completed a real turn against a real,
ambiently-authenticated provider. The original explanation was an OS keychain / cached-OAuth
credential store bypassing process-level isolation — and that explanation was **wrong**, caught
later by Doug against the pair's own earlier framing. The real cause: the ad hoc debug commands
that produced the incident (predating this harness) set only `PI_CODING_AGENT_DIR`, never
`SANDPIPER_CODING_AGENT_DIR`, and never overrode `PI_PACKAGE_DIR` — which inherited the invoking
session's own Sandpiper-branded value, making `SANDPIPER_CODING_AGENT_DIR` (never touched) the
name pi actually honored, which in turn inherited the _real_ agent dir. Real `settings.json`
loaded; real configured providers ran. **This harness's own `prepareIsolatedSpawn()` was never
affected** — it has set both agent-dir names unconditionally since it was written.

Believing the wrong explanation, this design built a "network-deny guard": an extension that
monkeypatched `fetch`/`https.request`/`http2.connect` inside every spawned process, with tests
that deliberately misconfigured spawns to prove it fired. That work found and fixed two real
implementation bugs along the way (recorded in the archived design doc and its task history
for the curious) — both real, both moot for the reason below.

**The guard was torn down entirely, not reframed, once the actual question got asked: what
situation causes a pinned `--provider` invocation to _not_ use the mock?** Answer: none exists.
An unknown provider is a hard error; an unresolvable model is a hard error; pi makes
resolution ambiguity an explicit error, not a silent fallback. The guard was scar tissue for a
threat model that doesn't describe how pi actually behaves. What replaced it:

- **Config isolation** (dual agent-dir names, always set) is the actual fix, proven directly by
  [`config-isolation-canary.e2e.test.ts`](./config-isolation-canary.e2e.test.ts):
  isolated, keyless, deliberately unpinned (the incident's exact shape) — hard error, no
  completion, confirmed.
- **Explicit provider/model pinning**, relying on pi's own hard-error behavior for anything
  else — no process-level interception layer backing it up, because none is needed.
- **`--offline`** for the one real concern that survived the teardown: startup-time incidental
  network calls made tests non-hermetic (slow, network-dependent) even when nothing was ever
  going to succeed. That's a determinism fix, not a safety one.

If you're tempted to rebuild interception machinery here, read the archived design doc's
postmortem section first — it exists specifically so this doesn't get rebuilt from scratch
against a threat that isn't real.

## Wave 1 coverage (AGENT-253)

- [`wave1-skill.e2e.test.ts`](./wave1-skill.e2e.test.ts) — the `skill` tool,
  isolated. Real filesystem skill load from a self-contained fixture and a real
  not-found error case, both through a real spawned RPC session.
- [`wave1-autotoon.e2e.test.ts`](./wave1-autotoon.e2e.test.ts) — autotoon,
  isolated (a padded bash-tool JSON result) and combinatoric (autotoon transforming
  [`probe-tool.ts`](./probe-tool.ts)'s JSON result — the real cross-extension seam, since
  autotoon has no knowledge of what produced the JSON it's converting), plus a below-threshold
  case proving the `MIN_JSON_BYTES` cutoff (256 characters, despite the name) is real, not
  cosmetic.
- [`wave1-compaction.e2e.test.ts`](./wave1-compaction.e2e.test.ts) — the
  AGENT-237(e) payoff hypothesis: manual compaction and steer-message delivery driven headlessly
  against the mock provider, through Pi's real compaction and turn machinery. Building it found
  two things. Pi's default `compaction.keepRecentTokens` leaves a short scripted conversation
  nothing to compact, so the test lowers it through `settingsJson`. The compaction summarization
  call does not receive the same context shape as a normal turn, so the mock's script cannot
  reliably serve it a chosen summary. The test therefore asserts structural claims (compaction
  succeeds with a non-empty summary, a steer-delivered message is in `get_entries` before
  compaction, a normal turn completes after it), not the summary's content.
- [`rpc-driver.test.ts`](./rpc-driver.test.ts) — direct unit coverage of `rpc-driver.ts`'s line
  buffering, added because real spawns don't reliably exercise multi-line-per-chunk or
  split-across-chunks stdout delivery (OS/timing-dependent, not something a passing integration
  test proves happened that run). Forces both cases deterministically via the extracted
  `extractCompleteLines()` function, plus the CRLF and U+2028/U+2029-non-splitting cases
  `docs/rpc.md` specifically warns `readline` gets wrong. Command/response correlation needed no
  separate test: every wave-1 test's `sendCommand()` calls already exercise it, dozens of times
  over.

## Renderer coverage (WEB-10)

- [`web-fetch-render.e2e.test.ts`](./web-fetch-render.e2e.test.ts) — two renderers that
  [`fixtures/renderer-fixture.ts`](./fixtures/renderer-fixture.ts) registers on the event bus reach
  `web_fetch` in a real session, and a call that names one is served by it. It also checks what the
  model is sent: the first request declares `web_fetch` with its `renderer` parameter,
  and no later request carries a prompt or tool change.

## Recording requests

Set `MOCK_RECORD_ENV_VAR` to a file path and the mock provider appends each request's context to
it as one JSON line. Pi carries the prompt sections and the tool declarations in the context's
system messages: one at the start, then one for each change. A test that expects a stable prompt
asserts that every request holds the same single system message.

## Other known limitations

- **The mock provider's scripting**: scripted multi-turn conversations and tool calls via
  `SANDPIPER_INTEGRATION_MOCK_SCRIPT` (JSON-encoded, see `mock-provider.ts`'s `MockScript` type
  and `encodeMockScript()`), indexed by how many assistant messages already exist in context —
  not a call counter, so it's immune to retries. Falls back to
  `SANDPIPER_INTEGRATION_MOCK_REPLY`'s single canned reply when no script is set. Does not
  reliably index compaction-summarization calls the same way: that call does not receive the
  same context shape as a normal turn.
- **`entry: 'sandpiper'` runs from source** (`packages/cli/sandpiper_standalone.ts` directly via
  `bun`, no build step). This keeps the development loop fast but does not test built output.
  Historically, AGENT-243 found a bug that appeared only in the compiled standalone binary,
  not in source execution. AGENT-253 deferred a compiled-binary smoke test at that time.
  Compiled executable delivery is now retired. Test the current JavaScript bundles and packed
  installation through the [build workflows](../../docs/dev/build-workflows.md) and
  [`packedCli.e2e.test.ts`](../packedCli.e2e.test.ts), rather than adding a compiled-binary lane.
- **Not covered**: background processes and Tattler between two processes. Both were left out
  of wave 1. Background-process tests need real waits or a fake-timer design, and Tattler tests
  need the harness to run and correlate two isolated processes with distinct identities.

## Placement note

These files carry the `.e2e.test.ts` suffix, so they run in the `e2e` project of the root `vitest.config.ts`, with a 30-second default timeout. `bun run test` runs them; `bun run test:unit` does not. The helper tests `harness.test.ts` and `rpc-driver.test.ts` start no process, so they stay in the unit lane.
