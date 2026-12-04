# Test-suite overhaul: work plan

Status: complete (2026-12-03). The maintainer agreed to the plan on 2026-12-02 and accepted all seven phases on 2026-12-03. Task: AGENT-347. Requirements: [prd.md](prd.md). Design: [sdd.md](sdd.md).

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

None. The startup and diagnostic unit tests call `main(deps)` in the test process. Tests for real processes and sockets run in the contract or end-to-end lane.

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

- No test imports or calls a module replacement API directly. The two preload strings in Phase 4 files remain until that phase.
- The production process, Bun, and import rules leave only the entry points and parked Chorus in the legacy allowlist. The Host adapter is a permanent exemption for the APIs it wraps, not a legacy exception. The console rule is Phase 5 work.
- No Phase 3 file in "Unit-lane exceptions" starts a process or opens a socket.
- The `ExtensionAPI` stub rule's allowlist has only the parked Chorus tests and the Phase 4 files.

### Phase 4: Entry points

Goal: both CLIs start through `main(deps)`.

Depends on: Phase 3.

Deliverables:

1. `main(deps): Promise<number>` for `sandpiper` and `sandpiper-system-prompt`, in modules that do not import Pi statically. The bin files and bundle entries become shims.
2. Startup failures, such as an invalid secret marker, become outcomes with an exit code.
3. `system_prompt_diagnostic.test.ts` (12 child processes) and the child-process test in `onepassword_bootstrap.test.ts` move to tests of `main`.
4. `devtools/e2e/github-identity.e2e.test.ts` (25 tests) splits up. Lifecycle cases move to the session harness. Git and jj configuration cases move to the contract lane. Environment cleanup for child processes stays end-to-end.
5. `SANDPIPER_PRINT_PI_VERSION` goes away. It prints before a session that then starts, so the first paint draws over it. `sandpiper --version` prints Pi's version as well as Sandpiper's. The maintainer decided this on 2026-12-03.
6. AGENT-356: `sandpiper-system-prompt` gets a per-block output mode. It prints each Sandpiper block under its template key, then the full prompt. It replaces the per-block file of the deleted `SANDPIPER_DUMP_SYSTEM_PROMPT`. It is part of this phase because it changes the same entry point.

The Pi 1.8.0 upgrade (AGENT-355) runs at the same time in its own workspace. Phase 4 does not change `patches/` or the Pi versions.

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
2. Outcomes and renderers for GitHub identity, 1Password startup and refresh, Tattler diagnostics, prompt contributions, deferred tools, and background processes. The eight `console` calls in Tattler go through the reporter or go away (four in `extensions/tattler/index.ts`, one in `tattler-identity.ts`, three in `tattler-ipc.ts`, of which two are background noise to delete). A console audit on 2026-12-03 classified every site.
3. Tool failures carry the outcome in `details`, the rendered text in `content`, and `isError`. Web-fetch and web-search set `isError` on failure.
4. One renderer test for each domain. The assertions on incidental wording change to assertions on outcomes.
5. Messages follow the console rule in the SDD ("Outcomes, renderers, and the reporter"): the console only when no session follows. A message produced before a session that will start is held and reported at `session_start`. This applies to the Tattler runtime-directory warning, which the entry point writes today.
6. The entry points write their remaining stderr and stdout through the output port, not `console`, so the console rule's allowlist can become empty.
7. The `ctx.ui.notify` calls without a fallback for print and JSON modes go through the reporter: `extensions/onepassword/index.ts` (refresh warning) and `extensions/system/startup-hooks.ts` (prompt-change warning and its diff notice).
8. TAT-89: Tattler sends the acknowledgement only after it dispatches a message, and reports a dispatch failure through the reporter.

Exit criteria:

- The `console` rule of the lint gate has no allowlist entry, except the parked Chorus files.
- A count with the inventory method finds no assertion on incidental wording outside renderer tests in the active unit and contract suites. The parked Chorus tests stay unchanged. Phase 6 owns the remaining end-to-end assertions.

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
5. Find out if Pi's `RpcClient` can replace the end-to-end RPC driver (`devtools/e2e/rpc-driver.ts` at the start of this phase).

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

The plan is complete when every PRD success criterion is measured and met. The maintainer accepted criteria 5 and 6 with the parked Chorus exception: the existing wording assertions and lint exemptions stay until the rewrite.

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
- The CLI entry points resolve Tattler's runtime directory. If the directory is unavailable, the CLIs warn and run without Tattler. At the end of Phase 2, the Tattler cue and standalone resource tests still opened real sockets under their sandbox directories.

### Phase 3 Track A (AGENT-350)

The Host port and its adapters are in `kvszporq`. The composition root and test migrations are in `xqsnupmo`. These results are from the main checkout before Track B was integrated.

`bun check` passed with no warnings. `bun run test` built the CLI and passed all lanes on Bun. It then passed the contract lane on Node. The built `sandpiper --version` and `sandpiper-system-prompt --json` matched on both runtimes with isolated paths.

| Measure                                         | After Phase 2               | After Phase 3 Track A       |
| ----------------------------------------------- | --------------------------- | --------------------------- |
| Test files / tests on Bun                       | 109 / 1063                  | 116 / 1025                  |
| Full Bun run, wall-clock time                   | 31.00 s                     | 51.98 s                     |
| Unit lane: files, tests, wall-clock time        | 90 files, 945 tests, 8.48 s | 93 files, 887 tests, 9.90 s |
| Unit lane: summed test file time                | Not reported                | 22.46 s                     |
| Contract lane: files and tests on both runtimes | 6 files, 62 tests           | 10 files, 82 tests          |
| Contract lane on Node, wall-clock time          | Not reported                | 0.97 s                      |
| End-to-end lane: files and tests                | 13 files, 56 tests          | 13 files, 56 tests          |
| Files that start any child process              | 27                          | 24                          |
| Files that use module replacement               | 8                           | 2 Phase 4 preloads          |
| Files with their own `ExtensionAPI` stubs       | 25                          | 13 before Track B           |
| Tests that fail on Bun                          | 0                           | 0                           |

The final rerun after an assertion-only change hit `spawnSync bun ETIMEDOUT` in `devtools/packedCli.e2e.test.ts`. Both packed CLI tests passed when rerun alone (27.09 s), and the Node contract lane passed again. No timeout changed.

The unit run checked 9,430 paths before and after `bun run test:unit`. It found no new or changed files at the top level of `$HOME` or under either real agent directory. The check excluded `sessions/` and `fling/` in each agent directory.

The startup cache tests now cover each session transition once for all the inputs it refreshes. This combines cases that only differed by the cached input. Existing Phase 2 session tests still cover identity changes and failures.

Differences from the plan:

- Real Git behavior, Unix socket file handling, and building the prompt editor page have contract tests. Unit tests fake commands, HTTP requests, and the Tattler transport.
- Production background-process output still uses Pi's `OutputAccumulator`. Its unit tests pass a fake buffer or test the renderer directly, so they do not spill output to the real temporary directory.
- The Git and jj environment overrides moved out of the test scripts. Tests that run either command set their own isolated environment.
- The two Phase 4 preload strings, the parked Chorus exceptions, and the Phase 5 console exceptions remain. The Phase 4 bootstrap tests changed only at call sites that now need explicit inputs.

### Phase 3 Track B and integration (AGENT-350)

Reviewer agents approved Track A and Track B after two rounds each. The maintainer accepted Phase 3 on 2026-12-03.

Track B is in five changes: `zxszquly` (clock), `prrxvmny` (startup header), `uzqoksqn` (system tools and AutoTOON), `ttokumsu` (Tattler inbox and receive), and `twmxxvpt` (the `ExtensionAPI` stub rule). A reviewer agent approved it after two rounds. The review found that no test covered the text the model reads when the skill tool fails. That text is now a typed outcome with one renderer and a test for each failure kind, plus a session test of a failing call.

The coordinator rebased Track B onto Track A. The only conflict was the factory list in `packages/cli/sandpiper_resources.ts`. The clock now takes `host.now` and the local time zone there. The stub rule's allowlist keeps only `extensions/chorus.test.ts` (parked) and `packages/cli/onepassword_bootstrap.test.ts` (Phase 4), because Track A had already removed the other casts.

After integration, `bun check` passed with no warnings. `bun run test` passed 116 files and 1034 tests on Bun in 35.6 s, then the contract lane on Node with 10 files and 86 tests. The unit lane passed 93 files and 892 tests in 10.5 s of wall-clock time and 24.3 s of summed file time. Another agent ran tests on the same machine during that run. A marker check found no new or changed files at the top level of `$HOME` or under either real agent directory, excluding `sessions/` and `fling/`.

Only the parked Chorus test and the Phase 4 file `onepassword_bootstrap.test.ts` still cast to `ExtensionAPI`. Only the two Phase 4 preload strings still replace modules.

#### Track A review fixes after integration

The fake Host fails tests for unscripted calls, even when the caller catches the error. The CLI entry points explicitly pass Tattler's production transport. The Keychain loader test injects SDK creation, and the prompt editor macro and its contract test live in the CLI package.

`bun check` passed with no warnings. `bun run test` passed 116 files and 1,042 tests on Bun in 34.79 s, then 10 files and 86 contract tests on Node in 0.92 s. The unit lane passed 93 files and 900 tests in 9.58 s. Four of the Bun tests are expected failures that prove the fake detects unscripted calls. The before/after marker compared 9,430 paths and found no changes. Both built CLI entry points also passed a smoke run on Bun and Node with isolated directories.

### Phase 4 (AGENT-351 and AGENT-356)

`nnnmupsv` moves Sandpiper startup into `main(deps)`. `topqwtlx` does the same for the diagnostic and adds `--blocks`. It also removes the CLI and runtime spawns from the startup unit tests. `rkyklxzu` splits GitHub identity tests across the three lanes. No test uses a preload to replace a module. The two bundle shims still use `process`. Their main functions do not.

`bun check` passed with no warnings. `bun run test` passed in 29.22 s on Bun and 1.46 s for the Node contract lane. Four of the Bun tests are expected failures that prove the fake detects unscripted calls. File times come from a separate Vitest JSON run. The wall time for the unit lane comes from `bun run test:unit`.

| Measure                                         | After Phase 4               |
| ----------------------------------------------- | --------------------------- |
| Test files / tests on Bun                       | 120 / 1,059                 |
| Summed file time / wall time (JSON run)         | 77.18 s / 37.04 s           |
| Unit lane: files, tests, wall time              | 96 files, 938 tests, 4.73 s |
| Contract lane: files and tests on both runtimes | 11 files, 88 tests          |
| End-to-end lane: files, tests, summed time      | 13 files, 33 tests, 58.94 s |
| Unit-lane process exceptions                    | 0                           |
| Module replacement preloads                     | 0                           |

The 13 prompt diagnostic tests took 0.48 s of file time. The 25 GitHub lifecycle tests took 0.84 s. The signed push and default profile cases took 1.96 s in the contract lane. The two child environment cases took 3.39 s in the end-to-end lane.

The unit run compared 9,146 paths before and after. It found no new or changed files at the top level of `$HOME` or under either real agent directory. The check excluded `sessions/` and `fling/` within the agent directories.

An offline install of the packed CLI passed on Bun 1.4.5 and Node 26.14.0, with isolated home, agent, runtime, and session directories. Bun used the installed launchers. Node ran the same bundles directly. The mock provider answered a print turn. `--version` printed Sandpiper 0.0.1 and Pi 1.7.0. The text after the block list matched the 5,585-character prompt from `--json`.

RPC exercised session behavior. On both runtimes, a prompt saved the first session. `new_session`, the RPC equivalent of `/new`, returned a new session ID and an empty transcript. A new process opened the old file with `--session`, recovered its ID and transcript, and answered another prompt.

The reviewer also ran the built CLI in a pseudo-terminal, a device that acts as a terminal for the test script. Bun passed start, a prompt, `/new`, and resume with `-c`. Node passed start, a prompt, and resume with `-c`. The Node script did not confirm `/new`.

The session sandbox now stubs only `HOME`, for Pi's automatic `~/.agents/skills` scan. It restores the previous value on disposal. SDD D13 records this boundary and the upstream limitation. Sandpiper code still takes filesystem paths as parameters.

#### Review fixes

The GitHub lifecycle cases check that notifications do not disclose private file text, the API body, or secret provider errors. A mutation that reports a raw process-probe error fails the leak check. New CLI tests check that malformed version arguments and subcommands reach Pi. They also check the single Tattler warning, the JSON payload, and the warning prefix that the prompt editor uses. Nested sandboxes now reject disposal out of order.

After the fixes, `bun check` passed with no warnings. `bun run test` passed 120 files and 1,068 tests on Bun in 28.48 s, including four expected failures. Node passed 11 files and 88 contract tests in 1.44 s. The marker run passed 96 unit files and 947 tests in 4.18 s, with no changes across 9,146 paths.

### Phase 4 integration with the Pi 1.8.0 upgrade (AGENT-355)

The maintainer accepted Phase 4 and the Pi 1.8.0 upgrade on 2026-12-03.

A reviewer agent approved Phase 4 after two rounds. The first round found that the split of the GitHub identity tests had dropped the check that failure notices do not leak secret or raw content. The check is back, and four leak mutations each fail it. The review also added tests for five startup behaviours that no test pinned, kept Pi's subcommands ahead of Sandpiper's `--version`, and made the sandbox fail loudly when nested sandboxes close out of order.

The Pi 1.8.0 upgrade (`tqznuzop`, plus the harness guard `llrukupu` against file transitions from in-memory sessions) sits on top of Phase 4. A separate reviewer approved it. The rebase had no conflicts. After `bun install`, `bun check` passed, and `bun run test` passed 120 files with 1067 tests and 4 expected failures on Bun, then 11 files and 88 tests of the contract lane on Node. The built bundles on Bun and on Node printed `Sandpiper 0.0.1` and `Pi 1.8.0`, answered a print turn with the mock provider, and printed four blocks with `--blocks`. A marker check around the unit lane found no new or changed files at the top level of `$HOME` or under either real agent directory, excluding `sessions/` and `fling/`.

### Phase 5 (AGENT-352 and TAT-89)

A reviewer agent approved Phase 5 after two rounds, and the maintainer accepted it on 2026-12-03.

`koorvknq` expands the reporter to handle outcomes from more than one domain. `wpywxvvw`, `kuoumtuw`, `onrnqvlo`, and `yqkyxrqw` move the remaining session notices through it. `oqslsyxy`, `wkyrptru`, `vxsspvyx`, and `oknpnrxm` give background process, web, and skill tools typed failures. `kyloluxt` replaces the remaining incidental wording checks in the active unit and contract suites.

Phase 4 already held the Tattler runtime directory warning until `session_start`. Phase 5 passes that warning through the reporter and preserves the one-time delivery. Both TypeScript CLI entry points still write through the output port. The launch scripts keep their missing-build error because no session can start. The `no-console` exceptions now cover only parked Chorus.

Tattler sends an acknowledgement only after dispatch succeeds. On failure, it returns one error frame with the incoming message ID and reports the cause to the receiving session. It combines failed listen attempts into one notice and no longer prints peer socket or close errors. The peer tools show skipped identity files to the model, not in the terminal. Other message wording stays the same. Web-fetch treats an HTTP error or invalid filter as a tool error. A valid filter that finds nothing still gives an informational result.

| Measure                                            | Phase 5 result                                        |
| -------------------------------------------------- | ----------------------------------------------------- |
| Bun, all lanes                                     | 130 files, 1,085 tests (4 expected failures), 27.29 s |
| Node, contract lane                                | 11 files, 89 tests, 1.68 s                            |
| Bun, unit marker run                               | 106 files, 963 tests (4 expected failures), 4.21 s    |
| Active non-renderer incidental wording assertions  | 32 before Phase 5, 0 after                            |
| Parked Chorus and end-to-end incidental assertions | 5 and 4, unchanged                                    |

The original inventory found 77 incidental assertions before the overhaul. The Phase 5 count uses the same literal heuristic on the start and end revisions. It excludes text that is the product, such as prompt sections, and fixture text that passes through unchanged. It also excludes wording checks in renderer tests.

The four remaining end-to-end assertions are in `config-isolation-canary.e2e.test.ts` (no API key), `mock-provider-scripting.e2e.test.ts` (script exhausted), `tattler-endpoint-cleanup.e2e.test.ts` (process exit), and `rootProductMetadata.e2e.test.ts` (bundle missing). Phase 6 owns those files.

`bun check` passed without warnings. The unit marker check found no new, removed, or changed paths among 9,147 entries at the top level of `$HOME` or in the two real agent directories. It excluded `sessions/` and `fling/` within the agent directories.

The built CLI ran with a mock model and separate home, agent, and runtime directories. In print mode, a missing GitHub identity file produced one startup error on stderr and one model reply on stdout. In RPC mode, the same failure produced one error notice. All 25 stdout frames parsed as JSON, and stderr was empty. Both invocations exited with status 0.

#### Review fixes

`xsxwytws` shares the dispatch and reply step between Tattler's socket server and its test transport. The session test checks the sender's tool error and the receiver's outcome. Removing the receiver's report makes that test fail. If the receiver's reporter throws, the sender still gets one correlated error frame. It says the report failed without sharing the private cause. The server accepts the next message. The socket test checks both results.

`mzoumzss` tests failing signing-key cleanup on quit and on token expiry. `tzokkpwn` lets editor tests distinguish stale state, locked tags, and other failures without comparing messages. It also gives the option and template errors typed fields. `zqqtyqwv` does the same for browser failures. The process manager's `spawn error` assertion stays: it checks buffered tool output that the model can read, not a separate user notice.

After the review fixes, `bun check` passed with no warnings. `bun run test` passed 130 files and 1,089 tests on Bun in 28.13 s, including four expected failures. Node passed 11 files and 90 contract tests in 1.52 s. The final marker run passed 106 unit files and 966 tests in 4.75 s. It found no new, removed, or changed paths among 9,147 entries. The wording count did not change.

### Phase 6 (AGENT-353)

A reviewer agent approved Phase 6, and the maintainer accepted it on 2026-12-03. The AGENT-357 fix (`xlywtqsv`, `qrouxyyr`) landed with it: on Node, a background process that closed after Pi disposed the print session no longer crashes the CLI. After the merge, `bun run test` passed 125 files with 1064 tests and 4 expected failures on Bun, and 12 files with 100 contract tests on Node.

The end-to-end lane went from 13 files and 33 tests to five files and five tests that start Sandpiper. There are ten CLI invocations: six in the packed smoke test and one each for the identity flag, inherited secrets, RPC and Tattler exit cleanup, and configuration isolation. The two print smoke cases against source or stock Pi went away. The RPC turn now calls a Sandpiper tool and ends the same process whose Tattler socket the test observed.

AutoTOON, compaction and steering, filesystem skill loading, and web-fetch renderer coverage now use the session harness. Product metadata and synthetic build and repack checks moved to the contract lane. The installed test keeps the checks that need a real tarball and installation. The isolated environment no longer passes ambient API keys to children. The canary plants an extension in a fake parent agent directory: bypassing isolation made that extension run, while the isolated CLI did not load it.

All four incidental wording assertions went away. The canary checks failure, no model reply, and no ambient extension load. The positive scripted-provider coverage now comes from real RPC and print turns; it does not test the fixture in a separate process. Tattler cleanup checks exit status and the socket. The missing-bundle contract checks exit status.

| Measure                            | Phase 6 result                                        |
| ---------------------------------- | ----------------------------------------------------- |
| All lanes with Vitest on Bun 1.4.5 | 124 files, 1,057 tests (4 expected failures), 35.05 s |
| Bun unit lane                      | 107 files, 953 tests (4 expected failures), 9.01 s    |
| Bun contract lane                  | 12 files, 99 tests, 2.92 s                            |
| Bun end-to-end lane                | 5 files, 5 tests, 32.72 s                             |
| Node 26.14.0 contract lane         | 12 files, 99 tests, 5.63 s                            |

`bun check` passed without warnings. One full `bun run test` took 42.44 s including build and both Vitest runs. The final run also passed with the same counts and took 100.58 s under heavier load (93.11 s on Bun and 4.30 s for the Node contract lane). The isolated lane times come from separate runs, so they do not sum to the total.

The unit marker run took 9.77 s including the snapshots. It found no added, removed, or changed paths across 4,838 entries in the top level of `$HOME` and the two agent directories. It excluded `sessions/` and `fling/`, plus the directory mtime of the separately active global-guidance `.git` checkout. The files under `.git` were still compared.

| Packed CLI runtime | Exact launcher form for a local npm install                                                                    | Verified versions   |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------- |
| Node               | `./node_modules/.bin/sandpiper ...` and `./node_modules/.bin/sandpiper-system-prompt --json --approve`         | 24.15.0 and 26.14.0 |
| Bun                | `bun ./node_modules/.bin/sandpiper ...` and `bun ./node_modules/.bin/sandpiper-system-prompt --json --approve` | 1.4.4 and 1.4.5     |

For `sandpiper`, the smoke runs `--version` and an offline `-p` turn with the scripted provider on each runtime. The package installs offline with scripts disabled and `--engine-strict` (npm 11.12.1 on Node 24.15.0 and npm 11.21.3 on Node 26.14.0). To repeat on the minimum: `mise exec node@24.15.0 bun@1.4.4 -- bun run build`, then `mise exec node@24.15.0 bun@1.4.4 -- bun run test:vitest -- devtools/packedCli.e2e.test.ts`. It passed in 32.73 s on that matrix row. A separate workspace smoke run with the same versions passed all three commands on each runtime. `RegExp.escape` and `node:sqlite` both worked on Node 24.15.0; jsdom's engine range sets that minimum in the Node 24 line.

The build still uses `--target=bun`. The exact split build with `--target=node` failed on the pinned Bun version because two output chunks shared a path. Node imports the working bundles through its new launchers. The Bun Vitest scripts now run the entry file directly: `--bun` previously made the apparent Node invocation start Bun through a PATH shim. The packed test records the actual runtime to prevent this false pass.

Pi's `RpcClient` completed a turn against built Sandpiper but forwarded an ambient variable missing from the isolated environment. It also hides malformed JSONL and does not expose the process exit status. The test uses a single direct spawn instead of the old multi-turn driver. See [D12](sdd.md#d12-the-installed-cli-starts-on-node-by-default). AGENT-357 was not exercised by the packed smoke and is outside this change.

### Phase 7 (AGENT-354)

Both [terminal spikes](sdd.md#terminal-lane) worked. The PTY test uses the built launcher, an isolated home and agent directory, and an offline scripted model. It checks the startup layout, Ctrl+C, resize, and terminal restore on Ctrl+D. It also enters `/new` and verifies that the next prompt runs without the old conversation, under both runtimes. The injected `Terminal` spike rendered a widget and a model reply and drove `/new` in process. It cannot replace a real terminal test for process or quit behavior.

The lint contract test first rejected the new suffix as a unit test. It passed once the terminal project got the same lint scope as end-to-end tests. Both lanes still prohibit module replacement. The terminal TypeScript project keeps Bun's global types out of production and the other tests. In a separate workspace, removing only the PTY resize made the layout assertion fail. Restoring it passed both runtime cases.

Before the terminal project had its own scheduling group, two of the first four paired full-suite rounds hit the 10 s Node startup deadline in one copy. The same terminal tests passed alone. The terminal project now runs after the other Bun projects, with no change to either timeout.

With this order, both copies of `mise exec node@24.15.0 bun@1.4.4 -- bun run test` passed in all five pairs (10/10 runs). Each pair started both copies at the same time and waited for both to finish. The copies ran in separate jj workspaces with their own `node_modules` and `dist/`. The pairs took 45.92, 66.71, 50.84, 60.68, and 71.12 s wall-clock. Every run passed 126 files and 1,071 cases on Bun (including four expected failures) and 12 files with 101 contract cases on Node.

To repeat the terminal stability check on the pinned runtime pair:

```sh
mise exec node@24.15.0 bun@1.4.4 -- bun run build
for i in $(seq 1 20); do
  mise exec node@24.15.0 bun@1.4.4 -- bun run test:vitest -- --project pty || exit 1
done
```

On the arm64 Mac, all 20 runs passed, for 40 cases across the two child runtimes. Each Vitest run took 2.17 to 12.77 s (median 3.57 s). The same cases also passed with neither `fd` nor `rg` on `PATH`.

The unit lane passed 108 files and 963 cases, including four expected failures. `mise exec node@24.15.0 bun@1.4.4 -- bash -c 'time bun run test:unit'` took 5.03 s wall-clock on a quiet run. A separate run with activity elsewhere on the machine took 10.13 s including `mise` startup.

The file timings come from an all-lane Bun run with Vitest's JSON reporter. The source count follows the baseline inventory. It counts process starts through helpers and child output parsed as JSON. It does not count output that appears only in a failure diagnostic or fake `Host` result fields. The terminal screen is a separate product surface, not an assertion on the byte stream.

| Measure                                                               | Phase 7 result                                                                                      |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Bun files / tests                                                     | 126 / 1,071 (4 expected failures)                                                                   |
| Summed Bun file time / Vitest wall-clock time                         | 70.81 s / 45.39 s                                                                                   |
| Node contract files / tests                                           | 12 / 101                                                                                            |
| Files that launch the real Sandpiper or Pi CLI                        | 6 files, 7 tests (5 end-to-end and 2 terminal cases), 51.24 s summed                                |
| Unexpected failures in the Bun census                                 | 0                                                                                                   |
| Files that start any child process                                    | 16 (10 contract, 5 end-to-end, 1 terminal)                                                          |
| Files reading child output for a check or asserting notification text | 13 (11 reading child output, 2 asserting notifications)                                             |
| Files that replace modules                                            | 0                                                                                                   |
| Files with their own `ExtensionAPI` stubs                             | 1 (`extensions/chorus.test.ts`)                                                                     |
| Incidental wording assertions outside renderer tests                  | 5 with the inventory's literal heuristic, 6 including a shorter fragment. All are in parked Chorus. |

The separate final gate used Bun 1.4.4 and Node 26.14.0. `bun check` passed without warnings in 6.91 s. `bun run test` passed with the same counts in 28.80 s (25.87 s for Bun Vitest and 1.46 s for Node Vitest).

The maintainer accepted Phase 7 (AGENT-354) on 2026-12-03. The [PRD scorecard](prd.md#phase-7-measurements-2026-12-03) records the outcome of each success criterion, including the accepted Chorus exception. The maintainer closed AGENT-347, and the plan is complete.

### Related background process follow-up

The maintainer accepted AGENT-358 on 2026-12-03. Each session owns its process manager. At shutdown, it sends `SIGTERM` to each managed child and escalates to `SIGKILL` if the child does not stop after the grace period. AGENT-359, which covers grandchildren of those processes, is deferred.
