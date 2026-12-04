# Test-suite overhaul: product requirements

Status: complete (2026-12-03). Task: AGENT-347. Design: [sdd.md](sdd.md). Plan: [work-plan.md](work-plan.md).

## Problem

Many Sandpiper tests test behavior through process output. They start the Sandpiper CLI or the Pi CLI as a child process, then search its stdout or stderr for words. A full run on 2026-12-02 measured 104 test files and 1044 tests:

- 14 files start the Sandpiper CLI or the Pi CLI. They use 119 s of the 128 s total test time. The other 90 files use 9 s.
- 26 files start child processes. 22 files assert on stdout, stderr, console output, or notification text.
- 9 files replace modules. They use `vi.mock`, or a Bun preload script that swaps `node:child_process` and the 1Password SDK inside a child process.
- At least 77 assertions compare the wording of errors and notifications, not the behavior that produced them.
- 24 files write their own partial copies of Pi's `ExtensionAPI` interface.

These tests are slow and unstable. AGENT-346 is an example. The identity-resume tests start the CLI two or three times for each case, at about 1 s for each start. When other suites run at the same time, the cases go past the 5-second limit and fail. The behavior under test is which identity applies after a resume, a session switch, or tree navigation. That behavior does not need a child process.

An assertion on output tests a side effect of the behavior, not the behavior. It fails when the wording changes and the behavior stays correct. It passes when the wording stays and the behavior changes.

The causes are in the production code as well as in the tests:

1. The two CLI entry points do all their work when they are imported. No function exists that a test can call, so a child process is the only way to test startup.
2. Extensions call `node:child_process`, `process.env`, `os.homedir()`, and Pi's `getAgentDir()` directly. Six modules keep state at module level. A test can only observe real processes and real files.
3. Failures and messages are strings. A test can only compare text.
4. No shared harness runs extension lifecycle behavior inside the test process. Lifecycle behavior is what extensions do at session start, resume, session switch, tree navigation, and reload. Three test files build their own Pi sessions, and none of them can replace a session.

A fifth cause is the project guidance. `.sandpiper/playbooks/development/typescript-and-tests.md` tells agents to "Emphasize real behavior over mocks." Agents write most tests in this repository, and they copy the easiest pattern that they find. Today the easiest pattern is to start the CLI.

The tests also run on a different runtime from the product. The test runner starts on Node, and the installed CLI starts on Bun. On Bun, 2 tests fail. One failure shows a real difference in product behavior: when a background process cannot start, Bun reports its exit signal as `undefined`, and Node reports `null`.

## Users

- The maintainer, who reviews the tests that agents write and runs the suite before a change lands.
- Coding agents, which write and change most tests. They follow the project guidance and copy the patterns that they find in the code.
- Contributors, who run `bun run test` and read the test rules in `CONTRIBUTING.md`.

## Goals

1. A test of behavior runs inside the test process. It starts no child process, and it reads no real user state.
2. A test asserts on typed values, such as results, failures, recorded model requests, and session entries. It asserts on text only when the text is the product, such as the system prompt or a rendered message.
3. Each kind of test has one place and one set of rules. A lane is a group of tests with the same rules. Lint rules in `bun check` enforce the rules of each lane.
4. One shared harness runs real Pi sessions with Sandpiper extensions inside the test process. All lifecycle tests use it.
5. A small set of end-to-end tests starts the real CLI. Each one tests something that only a real process can show, and it does not repeat a unit test.
6. Terminal tests with a pseudo-terminal exist only where the terminal screen is the product. A pseudo-terminal is an operating system device that acts as a terminal for a program.
7. The suite runs on Bun, which is the development runtime. The shipped CLI runs under Node and under Bun, and tests prove both.
8. The project guidance tells agents to use the patterns above, and it names the patterns to avoid.

## Non-goals

- A coverage target. This work changes how the tests test, not how much code they cover.
- Mutation testing. AGENT-109 covers it.
- Changes to Pi. Where Pi uses process-wide state, Sandpiper puts a narrow interface in front of it, and tests replace that interface.
- Removal of all end-to-end tests. They stay, and there are fewer of them.
- New tests for the parked Chorus code. Its existing tests stay as they are until its rewrite.
- Terminal tests on Windows.

## Success criteria

1. No test outside the end-to-end, contract, and terminal lanes starts a child process or replaces a module. `bun check` fails on a new violation.
2. The unit lane finishes in less than 10 seconds of wall-clock time on the maintainer's laptop.
3. The full suite passes five times in a row while a second copy of the suite runs at the same time. AGENT-346 fails in this condition today.
4. At most 10 end-to-end tests start the CLI. Today 88 tests in 14 files start it.
5. Only renderer tests assert on the wording of errors and notifications. A renderer is the one function that turns a typed result into text.
6. The legacy allowlist is empty. The legacy allowlist is the list of files that break the lane rules today and are exempt until they are migrated.
7. The packed CLI passes the same smoke test under Node 24 or later and under Bun.

### Phase 7 measurements (2026-12-03)

On 2026-12-03, the maintainer accepted all seven phases and counted criteria 5 and 6 as met with one exception. Parked Chorus (`extensions/chorus.ts`, `extensions/chorus/*`, and `extensions/chorus.test.ts`) keeps its wording assertions and lint exemptions until its rewrite.

| Criterion                            | Status             | Evidence                                                                                                                                                                                                                       |
| ------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Process and module boundaries     | Met                | The source audit found no real child processes in unit tests and no module replacement in any lane. The lint contract rejects both in a unit fixture. It still rejects module replacement in end-to-end and terminal fixtures. |
| 2. Unit lane under 10 s              | Met                | `bun run test:unit` took 5.03 s wall-clock on the maintainer's arm64 Mac in a quiet run. 108 files ran 963 cases, including four expected failures. A run with other activity took 10.13 s including the `mise` launcher.      |
| 3. Five consecutive paired full runs | Met                | After the PTY project moved to the end of the Bun run, all 10 copies of `bun run test` passed in five concurrent pairs. No timeout changed. The [work plan](work-plan.md#phase-7-agent-354) records the setup and times.       |
| 4. At most 10 end-to-end CLI tests   | Met                | Five end-to-end tests in five files start Sandpiper. Two separate terminal cases start the built launcher.                                                                                                                     |
| 5. Wording checks only in renderers  | Met with exception | The audit found no incidental wording checks outside `extensions/chorus.test.ts`. That file retains five checks counted by the inventory and one shorter `Timed out` check.                                                    |
| 6. Empty legacy allowlist            | Met with exception | `biome.json` still exempts `extensions/chorus.ts`, `extensions/chorus/chorus-runtime.ts`, and `extensions/chorus.test.ts`. No active code needs a legacy exemption.                                                            |
| 7. Packed smoke on Node and Bun      | Met                | The packed smoke passed under Node 24.15.0 and Bun 1.4.4 in the paired runs. It checks the version, an offline print turn, and the prompt diagnostic under each runtime.                                                       |
