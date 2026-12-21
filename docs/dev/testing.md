# Testing

Sandpiper's tests use Vitest. The filename suffix picks the test lane. Each lane has its own rules about what a test can touch, and `bun check` enforces them.

## Commands

| Need                                           | Command                                |
| ---------------------------------------------- | -------------------------------------- |
| Unit lane only, for the inner loop             | `bun run test:unit`                    |
| One file or directory, in any lane             | `bun run test:vitest -- <testpath>`    |
| Contract lane on Node                          | `bun run test:contract:node`           |
| Terminal lane, after `bun run build`           | `bun run test:vitest -- --project pty` |
| Full gate: build, every lane and both runtimes | `bun run test`                         |

`bun run test` builds `dist/`, runs every lane with Vitest on Bun, then runs the contract lane again with Vitest on Node. The packed CLI test launches the two installed commands under both runtimes. Keep a [supported Node.js version](build-system.md#cli-tarball) and npm on `PATH`. The scripts invoke Vitest's entry file with `bun`, not `bun --bun vitest`: `--bun` places a Bun-backed `node` shim on `PATH` and would prevent a test from exercising the installed Node launchers.

Do not use bare `bun test`. It runs Bun's own test runner, not Vitest.

## Lanes

| Lane       | Suffix               | What it tests                                                                                                           | Default timeout | Runtime                                              |
| ---------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------- |
| Unit       | `*.test.ts`          | Behavior, through injected fakes and real Pi sessions in the test process. Files only under a temporary directory.      | 5 s             | Bun                                                  |
| Contract   | `*.contract.test.ts` | An adapter against the real system it wraps: child processes, Unix sockets, `git`, `jj`, the patched Pi package, Biome. | 15 s            | Bun and Node                                         |
| End-to-end | `*.e2e.test.ts`      | The real CLI as a child process, with an isolated environment. Packing and installation.                                | 30 s            | Bun; packed CLI also runs on Node                    |
| Terminal   | `*.pty.test.ts`      | The real CLI in a pseudo-terminal. The screen grid, key input, resize, and terminal state on exit.                      | 30 s            | Bun on macOS and Linux; the CLI runs on Node and Bun |

No lane replaces modules or touches real user or installed production state. Unit tests use fakes rather than start child processes or assert on their stdout or stderr.

Unit tests for the bundled Pi packages and the notification library live in their own [repositories](../../extensions/README.md#bundled-packages). Sandpiper tests the integration of `pi-identity` and `pi-system-prompt-ext` with its CLI and patched Pi. The [prompt ownership contract](../../extensions/system/prompt-ownership.contract.test.ts) covers the prompt that reaches the provider. The [diagnostic tests](../../packages/cli/system_prompt_diagnostic.test.ts) cover the Sandpiper inspection path.

The contract lane runs on both runtimes because the shipped CLI runs on both. Adapters are where Node and Bun differ. For example, Bun reports the exit signal of a process that cannot start as `undefined`, and Node reports `null`. The [end-to-end lane](../../devtools/e2e/README.md) has five scenarios; keep it at ten or fewer tests that start Sandpiper.

## Writing tests

- Test behavior, not output. Assert on returned values, recorded calls, session entries, and model requests. Assert on text only when the text is the product, such as the system prompt or a rendered message, and keep wording checks next to the function that renders the text.
- Pass dependencies in. A function that runs a command, reads the environment, or touches the network takes that capability as a parameter, and the test passes a fake. Tests do not replace modules with `vi.mock`, `vi.doMock`, or Bun's `mock.module`.
- Run extension wiring with the [session harness](../../devtools/testing/session-harness.ts) instead of stubbing `ExtensionAPI` by hand.
- Keep end-to-end tests for what only a real process shows: flag parsing, exit status, environment inheritance by child processes, and cleanup at process exit. An end-to-end test does not repeat a unit test.
- Pass paths to the code under test, as [Test environment](#test-environment) describes.

## Testing the terminal UI

Start with a component test. Call `render(width)` for an assertion about one component. Use the session harness with a recording UI for an assertion about what an extension asks Pi to display.

If the test needs Pi's full layout but not an operating system terminal, use `InteractiveMode.init()` with an injected `Terminal`. When you add the first test of this kind, export an unbound runtime builder from [`session-harness.ts`](../../devtools/testing/session-harness.ts). Do not use `startProcess`, which already binds a recording UI. Call `stop()` and dispose the runtime after the test. This belongs in the contract lane: Pi probes for `fd` and `rg` with real processes during initialization. Do not start `run()` or send an exit key in the test process. The input loop has no cancellation port, and the quit path calls `process.exit`.

Use the terminal lane when a real terminal matters. A pseudo-terminal (PTY) gives the CLI a terminal device without opening a window. [The interactive test](../../devtools/pty/interactive.pty.test.ts) starts the built launcher under both runtimes with an isolated environment. It sends PTY output to `@xterm/headless`, which interprets the terminal controls and sends query replies back. Assert on the resulting screen grid or terminal state, not the order or content of raw bytes.

The startup snapshot covers the header, editor, and footer. It normalizes the sandbox path, version, and context counts. It leaves out the transcript, where Pi can show local notices about optional tools.

## Outcomes and messages

Define typed outcomes for each domain, and render their messages in one function. The packages own the types and message renderers for identity and prompt outcomes. Sandpiper-owned code sends user notices through the [shared reporter](../../extensions/system/reporter.ts). It calls `ctx.ui.notify` in interactive and RPC sessions. Without a UI, it writes to stderr through the output port, as in print and JSON modes.

Do not call `console` in production code. If startup produces a notice and a session will start, hold the notice and report it at `session_start`. The interactive UI can overwrite earlier console output. Use the output port for commands that start no session, such as `--help`, `--version`, or the prompt diagnostic. Use it also for fatal startup errors and exit-time fallback notices after the terminal is restored.

Use [`createTestReporter`](../../devtools/testing/test-reporter.ts) in extension tests. Assert on the outcome's domain, kind, and data. Test the message text in the domain's renderer test.

Return tool failures to the model, not through the reporter. Put the typed outcome in `details` and the rendered message in `content`, and set `isError`. Check `details` and `isError` in the recorded tool result. Check the model request when you need to prove the model saw the error.

## CLI startup

Call `main(deps)` to test startup for either CLI. Pass a fake Host, an output recorder, and a fake `loadPi`. Pi reads the real process environment and can exit the process. The prompt diagnostic can still use its real renderer with sandbox paths.

## Host

[`Host`](../../packages/core/src/host.ts) is the interface for process and network capabilities. Use `Pick<Host, ...>` to declare only the capabilities a function needs. The CLI entry points supply [`createNodeHost`](../../packages/core/src/node-host.ts), which uses APIs shared by Node and Bun. In production, `host.env` is the real `process.env`, so changes can reach child processes. Resolve paths such as the agent directory at startup and pass them as values.

Use [`createTestHost`](../../devtools/testing/test-host.ts) when the code takes a `Host`. Give it an environment and a clock, script commands or HTTP requests, then check the recorded calls. An unscripted call fails the test even if the code catches the error. If a test needs an unscripted call, list the expected calls in `expectedUnscripted`. Unit tests use the fake even when they load real Pi extensions in the session harness. Adapter contract tests use `createNodeHost` to test runtime behavior.

## Session harness

Use `createSandbox` for temporary directories, `createModelScript` for model replies, and `startProcess` for a real Pi session. The harness binds the runtime's session transitions and records UI events, model requests, tool results, and session entries. Pass sandbox paths to the extensions. When the test ends, dispose the process before removing the sandbox.

Pi scans `~/.agents/skills` even if you pass an agent directory. For this scan alone, the sandbox sets `HOME` to its own temporary home and restores the previous value when it closes. If a test opens nested sandboxes, close them in reverse order. This exception applies only to Pi's skill discovery, not to path resolution in Sandpiper.

Sessions start in memory by default. An in-memory session cannot switch to or import a session file. To test those operations, start with `session: 'new-file'` or open a saved file with `session: { open: path }`. Use paths inside the sandbox. New sessions and forks of an in-memory session stay in memory.

Queue one scripted reply per model request, including replies to tool results. Script UI dialog answers when the test opens a dialog. An unscripted request or dialog fails the test.

The harness fails on extension load errors and unexpected handler errors. If the test expects a handler error, set `allowExtensionErrors` and assert on `proc.errors`. To test Pi's print mode, use `runPrint`. It starts and disposes its own runtime. It returns the exit code and reply. A diagnostic on Pi's error port fails the test unless the test sets `allowPrintErrors`. With that option, the result also includes `errorOutput` when Pi reports a diagnostic. `errorOutput` is Pi's raw text: check that it is present, not its wording. An unscripted model request still fails.

## Test environment

Tests run in the environment of the shell that starts them. No global setup cleans it, so a run inside a Sandpiper session sees that session's variables. Each test controls what its code depends on:

- Code that reads or writes a file takes the path as a parameter. Production passes the real location, such as `$HOME` or the agent directory. The test passes a temporary directory.
- Code that needs anything else from the process takes it as a dependency, and the test passes a fake.
- A test that must change an environment variable stubs it with `vi.stubEnv` and restores it with `vi.unstubAllEnvs()`.

Bun fixes `os.homedir()` when the process starts, so a test that stubs `HOME` does not move it. Code must take paths as parameters, not derive them from `os.homedir()`.

The test scripts do not override Git or jj configuration. Contract and end-to-end tests that run these commands pass an isolated environment to the child process. The [end-to-end harness](../../devtools/e2e/harness.ts) does that for CLI tests.

## Lint gate

`biome.json` and the GritQL plugins in `devtools/lint/` enforce the lane rules:

| Rule                                                                                                                                                                                                  | Applies to                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| No `node:child_process` or `node:process` import                                                                                                                                                      | Production code (except the Host adapter) and unit tests                                                  |
| No global `process`                                                                                                                                                                                   | Production code and unit tests, except the Host adapter, CLI shims, and parked Chorus                     |
| No global `globalThis.process` or `Bun`                                                                                                                                                               | Production code and unit tests                                                                            |
| No `console` calls                                                                                                                                                                                    | Production code                                                                                           |
| No `new JSDOM()` without a `virtualConsole` option                                                                                                                                                    | Production code                                                                                           |
| No `node:os` import except `constants`, and no `getAgentDir` from Pi                                                                                                                                  | Production code; the Host adapter resolves OS paths, and the CLI entry points resolve the agent directory |
| No `vi.mock`, `vi.doMock`, or `mock.module`                                                                                                                                                           | All tests                                                                                                 |
| No `vi.spyOn(console, ...)`                                                                                                                                                                           | All tests                                                                                                 |
| No `expect(x.stdout)` or `expect(x.stderr)`                                                                                                                                                           | Unit tests                                                                                                |
| No `ExtensionAPI` stub casts: `as ExtensionAPI`, `as unknown as ExtensionAPI`, `<ExtensionAPI>x`, and casts to `Partial`, `Pick`, an indexed access of `ExtensionAPI`, or `ExtensionAPI \| undefined` | Tests and `test-helpers.ts` files                                                                         |

Files that broke these rules when the gate was added are on a legacy allowlist: the `!` entries in the `includes` of each plugin's override in `biome.json`, and the groups of overrides after the plugin overrides, which relax only the core rules that their files break. Remove a file from the allowlist when you migrate it, and do not add files to it. Nothing detects a stale entry, so remove entries as part of the migration. `devtools/lint/lint-gate.contract.test.ts` proves that each rule fires.

Parked Chorus (`extensions/chorus.ts`, `extensions/chorus/*`, and `extensions/chorus.test.ts`) keeps its existing wording assertions and lint exemptions until its rewrite. Do not copy these exceptions into active code or tests.

For the history of these rules, see the [test-suite overhaul design record](../../.sandpiper/archive/test-suite-overhaul/sdd.md).
