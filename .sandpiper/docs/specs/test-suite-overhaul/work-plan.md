# Test-suite overhaul: work plan

Status: draft, 2026-12-02, waiting for the maintainer's agreement. Task: AGENT-347. Requirements: [prd.md](prd.md). Design: [sdd.md](sdd.md).

## Baseline

Measured on 2026-12-02 with a full run on Bun. Each phase records the same numbers at its end.

| Measure                                                            | Baseline                    |
| ------------------------------------------------------------------ | --------------------------- |
| Test files / tests                                                 | 104 / 1044                  |
| Summed file time / wall-clock time                                 | 127.9 s / 36.7 s            |
| Files that start the Sandpiper CLI or the Pi CLI                   | 14 files, 88 tests, 118.9 s |
| Files that start any child process                                 | 26                          |
| Files that assert on stdout, stderr, console, or notification text | 22                          |
| Files that use module replacement                                  | 9                           |
| Files with their own `ExtensionAPI` stubs                          | 24                          |
| Assertions on incidental wording (errors, notifications, stderr)   | 77 (heuristic, lower bound) |
| Tests that fail on Bun                                             | 2                           |

The method for each number is in `.sandpiper/notes/test-overhaul/inventory.md`.

## Implementation sequence

The order follows hard dependencies. The guard rails come first, so that the problem stops growing (SDD D11). The session harness comes second, built for one real consumer, AGENT-346. The general boundaries come after the harness has proved its shape.

### Phase 1: Guard rails

Goal: stop new violations, and make the test runtime the development runtime.

Depends on: nothing.

Deliverables:

1. `test:vitest` runs Vitest on Bun (`bun --bun vitest`). The two Bun failures are fixed. `ProcessManager` turns an `undefined` exit signal into `null`, with a test. The cause of the failure in `extensions/github/index.test.ts:335` is found and fixed.
2. One Vitest project for each lane, selected by suffix: unit, contract, and end-to-end. Files under `devtools/integration/` move to `devtools/e2e/` with the `.e2e.test.ts` suffix. Tests that use real processes or real sockets get the `.contract.test.ts` suffix. The default test timeouts stay the same.
3. `test:contract:node` runs the contract lane under Node. `bun run test` runs every lane and `test:contract:node`. `bun run test:unit` runs the unit lane.
4. The setup file for the test environment (SDD, "Test environment").
5. The lint gate (SDD, "Lint gate") with the legacy allowlist created from the violations on that day. A test proves that a known violation fails `bun check`.
6. New guidance. The testing rules in `.sandpiper/playbooks/development/typescript-and-tests.md` describe the lanes, the patterns to use, and the patterns to avoid. They replace "Emphasize real behavior over mocks." `AGENTS.md`, `CONTRIBUTING.md`, and `devtools/README.md` change to match.

Exit criteria:

- `bun check` is clean, and `bun run test` passes.
- A new unit test that imports `node:child_process` fails `bun check`.
- The maintainer accepts the new guidance.

### Phase 2: Session harness and AGENT-346

Goal: build the shared session harness for a real consumer, and fix AGENT-346.

Depends on: Phase 1.

Deliverables:

1. `devtools/testing/session-harness.ts` with `createSandbox`, `createModelScript`, and `startProcess` (SDD, "Session harness"), with its own tests.
2. The Sandpiper changes that AGENT-346 needs:
   - `createSandpiperExtensionFactories` creates the identity flag state for each process. The module-level `identityFlags` is removed.
   - The startup hooks receive the agent directory and the home directory as values.
   - The startup hooks set the exit code through an injected function, not through `process.exitCode`.
   - The `Reporter` (SDD, "Outcomes, renderers, and the reporter") exists with its first domain. Identity failures are typed outcomes with one renderer, and the startup hooks report them through the reporter.
3. The 14 cases of `identity-resume.integration.test.ts` move to the session harness. One end-to-end test keeps the path from the `--identity` flag to the first model request.
4. The harness replaces `extensions/system/prompt-recording-harness.ts` and the session builders in `tattler-pending-cue.session.test.ts` and `standalone_resource_discovery.test.ts`.

Exit criteria:

- The identity tests run in the test process, and the file takes less than 1 s.
- AGENT-346 is closed.
- `prompt-recording-harness.ts` is deleted.
- The legacy allowlist has no entry for the migrated files.

### Phase 3: Host port and composition root

Goal: every side effect in loaded production code goes through the `Host` or through a value from the composition root.

Depends on: Phase 2.

Deliverables:

1. The `Host` interface in `packages/core`, the `createNodeHost()` adapter, its contract tests on Bun and Node, and the `createTestHost()` fake.
2. `Host.run` replaces `runCommand` and `RenderTools.run`. `ProcessManager` uses `Host.spawn` and `Host.env`.
3. `createSandpiperExtensionFactories(deps)` takes the `Host`, the agent directory, the 1Password startup object, and the reporter. The module-level state in the SDD list moves into per-process state. The inner seams that production does not use today are passed through.
4. The 9 files with module replacement and the 24 files with their own `ExtensionAPI` stubs move to fakes or to the session harness.

Exit criteria:

- No test uses module replacement.
- The production rules of the lint gate have allowlist entries only for the entry points, which Phase 4 migrates.

### Phase 4: Entry points

Goal: both CLIs start through `main(deps)`.

Depends on: Phase 3.

Deliverables:

1. `main(deps): Promise<number>` for `sandpiper` and `sandpiper-system-prompt`, in modules that do not import Pi statically. The bin files and bundle entries become shims.
2. Startup failures, such as an invalid secret marker, become outcomes with an exit code.
3. `system_prompt_diagnostic.test.ts` (12 child processes) and the child-process test in `onepassword_bootstrap.test.ts` move to tests of `main`.
4. `github-identity.integration.test.ts` (25 tests) splits up. Lifecycle cases move to the session harness. Git and jj configuration cases move to the contract lane. Environment cleanup for child processes stays end-to-end.

Exit criteria:

- These three files start no child process, except the end-to-end part.
- A live run of the packed CLI works: interactive start, a prompt, `/new`, resume, and print mode.

### Phase 5: Outcomes and renderers

Goal: tests assert on outcomes, not on wording.

Depends on: Phases 2 and 3.

Deliverables:

1. Every user-facing message goes through the reporter from Phase 2. In production, the reporter calls `ctx.ui.notify` when there is a UI and writes to stderr when there is none.
2. Outcomes and renderers for GitHub identity, 1Password startup and refresh, Tattler diagnostics, prompt contributions, deferred tools, and background processes. The nine `console` calls in Tattler go through the reporter.
3. Tool failures carry the outcome in `details`, the rendered text in `content`, and `isError`. Web-fetch and web-search set `isError` on failure.
4. One renderer test for each domain. The assertions on incidental wording change to assertions on outcomes.

Exit criteria:

- The `console` rule of the lint gate has no allowlist entry.
- A count with the inventory method finds no assertion on incidental wording outside renderer tests.

### Phase 6: End-to-end lane and portability

Goal: a small end-to-end lane that proves what only a real process shows, on both runtimes.

Depends on: Phase 4.

Deliverables:

1. The end-to-end lane holds at most 10 tests:
   - the packed CLI under Bun and under Node: `--version`, one print turn with the scripted provider, and `sandpiper-system-prompt`
   - the `--identity` flag path
   - one RPC turn with the Sandpiper extensions
   - inherited secrets are cleared at process start
   - the Tattler endpoint is removed at process exit
   - the isolation canary of the lane
2. `wave1-autotoon`, `wave1-compaction`, `wave1-skill`, and `web-fetch-render` move to the session harness.
3. The installed CLI starts on Node by default (SDD D12). The bin files get a `#!/usr/bin/env node` shebang. `engines` names the minimum Node version, after a test on that version. `README.md` and `docs/dev/build-system.md` say that the CLI runs on Node, and they give the tested command that runs it on Bun, such as `bun run --bun`.
4. The build target is chosen after the packed CLI smoke test passes on both runtimes. Today the build uses `--target=bun`.
5. Find out if Pi's `RpcClient` can replace `devtools/integration/rpc-driver.ts`.

Exit criteria:

- At most 10 end-to-end tests start the CLI.
- The packed CLI smoke test passes under Node and under Bun.
- The docs agree with the tested runtimes.

### Phase 7: Terminal lane

Goal: screen tests where the terminal screen is the product.

Depends on: Phase 1. It is scheduled last because the other phases remove more cost and more risk.

Deliverables:

1. A spike that runs `@xterm/headless` under Bun with `Bun.Terminal`. A second spike runs `InteractiveMode` with an injected `Terminal` in the test process.
2. If the first spike works: terminal tests for the startup screen, one key binding, a resize, and the terminal state after exit. `@xterm/headless` and `@types/bun` become dev dependencies.
3. If the second spike works: the playbook says when to use it in place of the terminal lane.

Exit criteria:

- The terminal lane runs in `bun run test` and passes 20 runs in a row.
- If a spike fails, the result goes into the SDD and the work plan, and the maintainer decides what follows.

### End of the plan

The plan is complete when every PRD success criterion is measured and met, and the legacy allowlist is empty. The documents then move to `.sandpiper/archive/`.

## Verification

Each phase passes these steps before the next phase starts:

1. `bun check` is clean, with zero errors and zero warnings.
2. `bun run test` passes.
3. A reviewer agent reviews the phase diff.
4. The baseline table is measured again, and the result is recorded below.
5. If the phase changed production startup (Phases 2, 3, 4, and 6), a live run of the packed CLI works.
6. The maintainer accepts the phase.

## Rollout

Tests do not ship. The production changes ship: the `Host`, the composition root, `main(deps)`, and the outcomes. Each phase lands as a stack of jj changes, and the suite passes at each change. The legacy allowlist lets a migration stop at any file without a broken gate.

If a phase breaks the CLI, `jj revert` on the changes of that phase restores the earlier behavior. Changes inside a phase are ordered so that the production change comes before the test migration that uses it.

## Task breakdown

AGENT-347 is the parent task. After the maintainer agrees to this plan, each phase becomes a subtask of AGENT-347, with the deliverables of this document. AGENT-346 links to the Phase 2 subtask, and Phase 2 closes it.

## Open questions

None. The maintainer answered the runtime question on 2026-12-02 (SDD D12).

## Results

No phase is complete yet.
