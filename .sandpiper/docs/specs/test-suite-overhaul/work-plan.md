# Test-suite overhaul: work plan

Status: agreed by the maintainer on 2026-12-02. Phase 1 and Phase 2 complete on 2026-12-03. Phase 3 in progress. Task: AGENT-347. Requirements: [prd.md](prd.md). Design: [sdd.md](sdd.md).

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

## Unit-lane exceptions

Phase 1 moved only the files whose whole purpose is a real process or a real socket to the contract lane. The files below mix unit tests with real processes or sockets, so they stay in the unit lane until a later phase migrates them. The lint gate sees only the files that import `node:child_process` themselves. The others start processes or open sockets through the code under test, so this list is the record.

| File                                                                             | Real process or socket                           | Phase |
| -------------------------------------------------------------------------------- | ------------------------------------------------ | ----- |
| `extensions/web-fetch/src/render.test.ts`                                        | `sleep` and shell scripts through `runCommand`   | 3     |
| `extensions/system/background-process-tools.test.ts`                             | `sh` through a real `ProcessManager`             | 3     |
| `extensions/web-search/src/project-trust.test.ts`                                | `sh` through `execSync` in the code under test   | 3     |
| `packages/cli/prompt_editor/diagnostic.test.ts`                                  | the runtime, started by the code under test      | 3     |
| `packages/cli/prompt_editor/page_assets.test.ts`                                 | `bun`, to build the editor page                  | 3     |
| `extensions/github/index.test.ts`                                                | `git`, `jj`, and a loopback HTTP server          | 3     |
| `extensions/tattler/index.test.ts`                                               | Unix sockets                                     | 3     |
| `extensions/tattler/tattler-identity.test.ts`                                    | the runtime, to create a dead socket             | 3     |
| `extensions/tattler/tattler-pending-cue.session.test.ts`                         | Unix sockets                                     | 3     |
| `packages/cli/standalone_resource_discovery.test.ts`                             | Unix sockets through the bundled Tattler factory | 3     |
| `extensions/web-fetch/src/fetch.test.ts`, `llms-txt.test.ts`, `pipeline.test.ts` | loopback HTTP servers                            | 3     |
| `packages/cli/standalone_bootstrap.test.ts`                                      | the runtime, in one test                         | 4     |
| `packages/cli/system_prompt_diagnostic.test.ts`                                  | the CLI                                          | 4     |
| `packages/cli/onepassword_bootstrap.test.ts`                                     | the CLI, with a preload module swap              | 4     |

## Implementation sequence

The order follows hard dependencies. The guard rails come first, so that the problem stops growing (SDD D11). The session harness comes second, built for one real consumer, AGENT-346. The general boundaries come after the harness has proved its shape.

### Phase 1: Guard rails

Goal: stop new violations, and make the test runtime the development runtime.

Depends on: nothing.

Deliverables:

1. `test:vitest` runs Vitest on Bun (`bun --bun vitest`). The two Bun failures are fixed. `ProcessManager` turns an `undefined` exit signal into `null`, with a test. The cause of the failure in `extensions/github/index.test.ts:335` is found and fixed.
2. One Vitest project for each lane, selected by suffix: unit, contract, and end-to-end. Files under `devtools/integration/` move to `devtools/e2e/` with the `.e2e.test.ts` suffix. Tests that use real processes or real sockets get the `.contract.test.ts` suffix. The area timeouts (10 s for core, 15 s for web-fetch and web-search) become lane timeouts: 5 s for unit, 15 s for contract, and 30 s for end-to-end.
3. `test:contract:node` runs the contract lane under Node. `bun run test` runs every lane and `test:contract:node`. `bun run test:unit` runs the unit lane.
4. The test environment (SDD, "Test environment"). There is no global environment sandbox (SDD D13). The test scripts set the Git and jj configuration variables. The startup hooks take the agent directory and the directory for the prompt change diff as parameters, and the entry points resolve both.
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
   - The startup hooks set the exit code through an injected function, not through `process.exitCode`.
   - The `Reporter` (SDD, "Outcomes, renderers, and the reporter") exists with its first domain. Identity failures are typed outcomes with one renderer, and the startup hooks report them through the reporter.
3. The 14 cases of `devtools/e2e/identity-resume.e2e.test.ts` move to the session harness, in the unit lane. One end-to-end test keeps the path from the `--identity` flag to the first model request.
4. The harness replaces `extensions/system/prompt-recording-harness.ts` and the session builders in `tattler-pending-cue.session.test.ts` and `standalone_resource_discovery.test.ts`.
5. `prompt-ownership.test.ts` splits in two. The change that the startup hooks make to `systemPromptOptions` in `before_agent_start` becomes a function with typed inputs, and unit tests call it directly. About six tests stay on the session harness as contract tests of Pi: the prompt reaches the model on a user run, on a run that an extension starts, after a resume, and on a fresh session whose first run an extension starts; the transcript records it where `/export` reads it; and each request extends the previous one byte for byte. The maintainer asked for this split on 2026-12-03.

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
5. A lint rule rejects hand-written `ExtensionAPI` stubs in tests (`as unknown as ExtensionAPI` and `as ExtensionAPI` casts). Its legacy allowlist keeps only the parked Chorus tests and the Phase 4 files at the end of the phase.

Phase 3 runs as two parallel tracks with separate file ownership. Track A builds the `Host`, the composition root, and the seams, and migrates the tests that depend on them. Track B moves the `ExtensionAPI` stubs of the self-contained extensions (autotoon, the clock, context management, deferred tools, the skill tool, the startup header, turn control, and four Tattler modules) to the session harness or to functions with typed inputs, and adds the lint rule. The coordinator integrates the two tracks.

Exit criteria:

- No test uses module replacement.
- The production rules of the lint gate have allowlist entries only for the entry points, which Phase 4 migrates.
- No Phase 3 file in "Unit-lane exceptions" starts a process or opens a socket.
- The `ExtensionAPI` stub rule's allowlist has only the parked Chorus tests and the Phase 4 files.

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
- No Phase 4 file in "Unit-lane exceptions" starts a process.
- A search for `mock.module` finds no preload script in a template string. The lint gate cannot see code inside strings.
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

AGENT-347 is the parent task. Each phase is a subtask of AGENT-347:

| Phase                              | Task      |
| ---------------------------------- | --------- |
| 1. Guard rails                     | AGENT-348 |
| 2. Session harness and AGENT-346   | AGENT-349 |
| 3. Host port and composition root  | AGENT-350 |
| 4. Entry points                    | AGENT-351 |
| 5. Outcomes and renderers          | AGENT-352 |
| 6. End-to-end lane and portability | AGENT-353 |
| 7. Terminal lane                   | AGENT-354 |

AGENT-346 links to AGENT-349, and Phase 2 closes it.

## Open questions

None. The maintainer answered the runtime question on 2026-12-02 (SDD D12).

## Results

### Phase 1 (AGENT-348)

Accepted by the maintainer on 2026-12-03, with the new testing guidance. Built on 2026-12-02 and 2026-12-03 as six jj changes: `zxknzyuv`, `zroyuttx`, `mypktpxx`, `qmqqrlsm`, `mrrktppx`, and the follow-up `lxzluovr`. A reviewer agent approved after two rounds. `bun check` is clean, and `bun run test` passes: 106 files and 1051 tests on Bun, then 5 files and 56 tests of the contract lane on Node. A unit test that imports `node:child_process` fails `bun check`.

A follow-up change removed the global environment sandbox (see "Differences from the plan"). After it, `bun run test` passes with 105 files and 1048 tests on Bun. The unit lane has 87 files and 923 of these tests. The contract lane then passes on Node with the same 5 files and 56 tests. The table below shows the numbers from before the follow-up.

Measured on a quiet machine after the phase:

| Measure                                           | Baseline         | After Phase 1              |
| ------------------------------------------------- | ---------------- | -------------------------- |
| Test files / tests                                | 104 / 1044       | 106 / 1051                 |
| Summed file time / wall-clock time (full Bun run) | 127.9 s / 36.7 s | 114 s / 32.4 s             |
| Unit lane: files, tests, wall-clock time          | none             | 88 files, 926 tests, 8.7 s |
| Contract lane: files, tests                       | none             | 5 files, 56 tests          |
| End-to-end lane: files, tests, summed time        | none             | 13 files, 69 tests, 92.6 s |
| Tests that fail on Bun                            | 2                | 0                          |

Phase 1 moved files between lanes. It did not change the counts of files that start the CLI, start processes, assert on output, replace modules, or stub `ExtensionAPI`.

Differences from the plan:

- The lane timeouts replace the area timeouts (5 s unit, 15 s contract, 30 s end-to-end). The maintainer accepted this on 2026-12-03.
- `identity-resume.e2e.test.ts` now runs with the 30 s end-to-end timeout, so AGENT-346 does not show until Phase 2 moves the file to the unit lane.
- Phase 1 first built a Vitest global setup that cleaned the environment and pointed `HOME` and the agent directory at a temporary directory. The maintainer rejected it (SDD D13), and a follow-up change removed it. The test scripts set the Git and jj configuration variables again, as they did before Phase 1.
- The follow-up change also did Phase 2 and Phase 3 work. The startup hooks take the agent directory and the directory for the prompt change diff as parameters. The skill tool writes its metrics to the agent directory it is given, and web-search reads its settings from the agent directory it is given. `sandpiper` passes Pi's agent directory and `$HOME`. `sandpiper-system-prompt` passes its agent directory and no diff directory, so it writes no diff. No unit test now reads or writes the real agent directory through these modules.
- The follow-up change removed the environment variable that made Sandpiper dump its system prompt to stderr and to a file in the home directory, then exit. `sandpiper-system-prompt` replaces it.
- The gate denies the `Bun` global in production code, because the CLI must run on Node.
- Mixed files stay in the unit lane. "Unit-lane exceptions" lists them.

### Phase 2 (AGENT-349)

A reviewer agent approved after three rounds, and the maintainer accepted the phase on 2026-12-03.

The shared session harness, typed identity outcomes, and migrated tests are in `lpnznxmz`, `zrtynwvz`, and `rxqxvzou`. All 14 identity cases run in process. The identity file now has 18 tests. It also covers an extension-started turn with an invalid saved identity and checks failure reporting in print, JSON, RPC, and TUI modes. One end-to-end test checks the path from `--identity` to the first model request. Six contract tests cover prompt ownership on Bun and Node.

`bun check` is clean. `bun run test` passes: 109 files and 1063 tests on Bun, then 6 files and 62 contract tests on Node. The Bun step took 31.45 s in that run. A manual run of the packed CLI passed both the valid identity and unreadable identity cases. With isolated directories, the source CLI reported a symlink loop and an invalid saved entry once each in both print and JSON modes. All four runs exited with code 1. When no Tattler runtime directory was available, the source CLI still printed the model reply, and the diagnostic CLI returned valid prompt JSON. Both warned once and exited with code 0.

A marker check around `bun run test:unit` found no new paths or modified files at the top level of `$HOME` or inside either real agent directory. The check excluded `sessions/` and `fling/` within the agent directories.

Measured on 2026-12-03 after the review fixes. File times come from the Vitest JSON report. Wall times are the durations Vitest reports. The identity file took 0.23 s focused, 0.65 s in the unit run, and 0.77 s in the run of all lanes.

| Measure                                                            | After Phase 2               |
| ------------------------------------------------------------------ | --------------------------- |
| Test files / tests                                                 | 109 / 1063                  |
| Summed file time / wall-clock time (full Bun run)                  | 98.0 s / 31.00 s            |
| Unit lane: files, tests, wall-clock time                           | 90 files, 945 tests, 8.48 s |
| Contract lane: files, tests                                        | 6 files, 62 tests           |
| End-to-end lane: files, tests, summed time                         | 13 files, 56 tests, 75.5 s  |
| Files that start the Sandpiper CLI or the Pi CLI                   | 14 files, 75 tests, 88.6 s  |
| Files that start any child process                                 | 27                          |
| Files that assert on stdout, stderr, console, or notification text | 21                          |
| Files that use module replacement                                  | 8                           |
| Files with their own `ExtensionAPI` stubs                          | 25                          |
| Assertions on incidental wording (errors, notifications, stderr)   | At least 76 (heuristic)     |
| Tests that fail on Bun                                             | 0                           |

The 14 CLI-file count includes every test in those files, as in the baseline. The packed CLI alone took 30.9 s in the measured run. The process count includes the lint contract test from Phase 1. The baseline omitted the stub in `startup-hooks.test.ts`. The module count excludes the lint test's fixture string. The wording count excludes the identity renderer test.

Differences from the plan:

- `runPrint` lets Pi bind and dispose its own runtime. An optional output port in the local Pi patch lets tests read the reply without capturing global streams. Tests can opt in to receiving error-port text when they expect print mode to fail.
- The harness migration also covers `deferred-tools-prompt.test.ts`, the other caller of the deleted prompt recorder.
- The CLI entry points resolve Tattler's runtime directory. If the directory is unavailable, the CLIs warn and run without Tattler. The Tattler cue and standalone resource tests pass a sandbox directory. Both still open real sockets and stay on the unit-lane exception list for Phase 3.
