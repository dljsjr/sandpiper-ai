# Test-suite overhaul: software design

Status: draft, 2026-12-02. Task: AGENT-347. Requirements: [prd.md](prd.md). Plan: [work-plan.md](work-plan.md).

## Summary

Behavior tests move into the test process. To make that possible, the production code gets explicit boundaries:

- The CLI entry points become `main(deps)` functions.
- One `Host` port carries every operating system and network capability. Production code receives it from a composition root.
- Module-level state moves into per-process state that the composition root creates.
- Failures and user-facing messages become typed outcomes. One renderer for each domain turns an outcome into text.

Tests use these boundaries in four lanes: unit, contract, end-to-end, and terminal. A shared session harness runs real Pi sessions with Sandpiper extensions inside the test process. Lint rules in `bun check` enforce the lane rules. A legacy allowlist exempts the files that break the rules today, and it only shrinks.

The evidence for this design is in three local notes, which are not committed: `.sandpiper/notes/test-overhaul/inventory.md` (every test file, classified and timed), `boundaries.md` (production side effects, seams, and errors), and `harness.md` (the Pi SDK surface, the AGENT-346 case study, and Bun PTY).

## Terms

- Lane: a group of tests with the same rules about what they can touch. Each lane is one Vitest project.
- Port: an interface through which production code reaches the operating system or the network.
- Adapter: the production implementation of a port.
- Fake: a test implementation of a port, written by hand. It keeps real behavior over in-memory state.
- Module replacement: swapping a module for a test double by its import path, with `vi.mock`, `vi.doMock`, or Bun `mock.module`.
- Composition root: the one place that creates the production objects and gives them their dependencies.
- Session harness: test support that runs Pi sessions with Sandpiper extensions inside the test process.
- Harness process: one simulated CLI invocation inside the session harness.
- Outcome: a typed value that describes a result or a failure. It is a discriminated union with a `kind` field.
- Renderer: the one function that turns the outcomes of a domain into text.
- Lint gate: the lint rules in `bun check` that enforce the lane rules.
- Legacy allowlist: the files that break a lint gate rule today. They are exempt until they are migrated.

## Constraints

These facts come from the evidence notes. Each one limits the design.

1. Changing `process.env` is product behavior. The GitHub and 1Password extensions export secrets into `process.env` so that child processes inherit them (`extensions/github/vcs.ts:52,200`, `extensions/onepassword/environment-sync.ts:39-42`). Background processes start with `env: process.env` (`packages/core/src/process-manager.ts:160`). A port can make the environment explicit, but it cannot hide it.
2. Pi reads and writes the global `process.env`. `getAgentDir()` reads it on every call, `applyAgentDirArg` writes it, and `pi.main` can call `process.exit`. A test of `main(deps)` must replace the Pi surface. The session harness instead calls Pi's SDK with explicit paths and settings.
3. Pi's SDK can run sessions in the test process with no child process. The parts are `createAgentSessionServices`, `createAgentSessionFromServices`, `createAgentSessionRuntime`, `SessionManager`, `SettingsManager.inMemory`, inline extension factories, `extensionFlagValues`, and the faux provider from pi-ai. A spike reproduced AGENT-346 cases in about 50 ms. The subprocess file takes 13.8 s.
4. A host of the Pi runtime must register `setRebindSession`, or a replaced session gets no `session_start`. It must also bind `commandContextActions`, or `ctx.newSession`, `switchSession`, `navigateTree`, `fork`, and `reload` do nothing.
5. `runPrintMode` runs in the test process. `runRpcMode` does not, because it takes over stdin and stdout and calls `process.exit`.
6. Product code uses no Bun APIs. The same bundles run under Node and Bun. The installed launchers default to Node (D12).
7. Two modules use local variables named `process`. A text search for `process.` gives false results, so the lint gate must resolve globals. Biome's `noRestrictedGlobals` does this. A spike on Biome 2.5.13 showed that it ignores a shadowed `process` parameter.
8. Biome overrides can change rule options for single files, and an override can add a GritQL plugin for the files that its `includes` select. A GritQL `$filename` is an absolute path, so a plugin that filters on it depends on where the repository is checked out. Spikes showed all three.
9. No CI exists. `bun run test` is the only full gate.

## Test lanes

The filename suffix sets the lane. Vitest projects and lint overrides select files by suffix.

| Lane       | Suffix               | Can touch                                                                                | Cannot touch                                                                         | Runtime                                           |
| ---------- | -------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Unit       | `*.test.ts`          | Fakes, the session harness, and real files under a temporary directory from test support | Child processes, module replacement, real user state, stdout and stderr of a process | Bun                                               |
| Contract   | `*.contract.test.ts` | Real child processes, real sockets, and real binaries such as `git` and `jj`             | Module replacement, real user state                                                  | Bun and Node                                      |
| End-to-end | `*.e2e.test.ts`      | The real CLI as a child process, through the isolated spawn helpers                      | Module replacement, real user state                                                  | Bun, and Node for the packed CLI                  |
| Terminal   | `*.pty.test.ts`      | The real CLI in a pseudo-terminal, with a terminal emulator that gives a screen grid     | Module replacement, real user state                                                  | Bun on macOS and Linux; child CLI on Node and Bun |

A unit test asserts on outcomes and typed state. A contract test proves that an adapter keeps its port's contract on a real system. An end-to-end test proves something that only a real process shows, such as flag parsing, exit status, environment inheritance, or cleanup at process exit. A terminal test proves something that only a real terminal shows, such as the startup screen, a key binding, a resize, or the terminal state after exit.

An end-to-end test does not repeat a unit test. If an end-to-end test seems to need the assertions of a unit test, the boundary between them is wrong. Fix the boundary.

The default timeouts are 5 s for unit, 15 s for contract, and 30 s for end-to-end and terminal. A unit test that needs more time does work that belongs behind a fake.

`bun run test` builds `dist/` and runs every lane with Vitest under Bun. It runs the contract lane a second time with Vitest under Node. The packed smoke test launches the installed CLI under both runtimes. `bun run test:unit` runs only the unit lane, for the inner loop of development.

The end-to-end lane has at most ten tests that start the CLI. The retained process boundaries are packed installation, the identity flag, inherited secrets, a turn over RPC, exit without `session_shutdown`, and configuration isolation. The RPC and exit checks share one turn.

## Components

### Host port

`Host` carries every capability that reaches the operating system or the network. It lives in `packages/core`. Functions declare only the part that they use, with `Pick<Host, ...>`. The repository already uses this pattern with `Pick<ExtensionAPI, ...>`.

```ts
export interface Host {
  readonly env: Record<string, string | undefined>; // production: process.env, changed in place, inherited by children
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly pid: number;
  readonly uid: number | undefined;
  readonly homeDir: string;
  readonly tmpDir: string;
  now(): number;
  fetch: typeof globalThis.fetch;
  run(
    command: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<RunResult>;
  spawn(
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ): SpawnedProcess;
  isProcessAlive(pid: number): boolean;
  onExit(handler: () => void): () => void;
  setExitCode(code: number): void;
  setTitle(title: string): void;
}

export interface RunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null; // the adapter turns Bun's undefined into null
  readonly stdout: string;
  readonly stderr: string;
}
```

[`createNodeHost()`](../../../../packages/core/src/node-host.ts) is the adapter. It uses only APIs that Node and Bun both provide. Its contract tests run under both runtimes.

- `run` returns the captured output and the exit code or signal, including a nonzero exit. It rejects if starting the command fails, the timeout elapses, or the caller aborts. Commands are direct unless a trusted configuration command explicitly asks for a shell.
- `spawn` returns a `SpawnedProcess` with event registration and lifecycle methods, not the runtime's native child-process type. Its close event turns Bun's missing signal into `null`, including when a command cannot start.
- Real filesystem access takes explicit paths (D8). The CLI entry points supply Tattler's production socket transport, which adapts `node:net`. The extension has no default transport. Unit tests use regular files in a sandbox to drive the endpoint watcher, and socket binding and cleanup stay in contract tests.

`run` replaces the runners in version control detection and web-fetch. Web-fetch gives renderers a command runner that fixes the request's timeout, cancellation signal, and output limit. Version control detection is async, but the prompt renderer is still synchronous: the startup hook loads and caches the version control result before it renders. `spawn` replaces the direct child process call in `ProcessManager`.

`createTestHost()` is the fake. It records calls and supplies a test environment, clock, HTTP routes, command results, spawned children, exit handlers, and exit code. An unscripted run, spawn, or fetch fails the test after cleanup, even when the caller catches the error. A test can declare the exact calls it expects to be unscripted.

Paths that Sandpiper derives, such as the agent directory and the Tattler runtime directory, are values. The composition root resolves them once and passes them on. Code does not call `getAgentDir()` or `homedir()`.

### Composition root and per-process state

`createSandpiperExtensionFactories(deps)` is the composition root for extensions. It takes the `Host`, the agent directory, and the objects that the CLI shares with extensions, such as the 1Password startup object. It creates the per-process state once, and the factories close over it. Pi runs inline factories again on `/reload`, so state that must survive a reload lives in this per-process state, not in a factory.

```ts
export interface SandpiperExtensionDeps {
  readonly host: Host;
  readonly agentDir: string;
  readonly tattlerRuntimeDir: string | undefined;
  readonly tattlerTransport: TattlerTransport;
  readonly onePassword: OnePasswordStartup;
  readonly reporter: Reporter;
}

export function createSandpiperExtensionFactories(
  deps: SandpiperExtensionDeps,
): InlineExtension[];
```

Phase 2 moved identity flag state into each Sandpiper invocation. The CLI entry points also resolve the Tattler runtime directory and pass it to the extension. If it is unavailable, Sandpiper runs without Tattler and warns at `session_start`. The prompt diagnostic warns on its error port because no interactive session follows.

These remaining module-level states move into per-process state:

- `onePasswordStartup` in `extensions/onepassword/startup.ts:115`
- the GitHub identity cache in `extensions/github/index.ts:46`
- `keyDirectories` and its exit listener in `extensions/github/vcs.ts:27`
- the Tattler server, endpoint, and watchers in `extensions/tattler/index.ts:49-52,84`

The Turndown conversion service still has no per-process meaning. The llms.txt probe and web-search command caches close over their Host, so different invocations cannot share answers from different hosts.

The composition root also passes the seams that exist today on inner functions and that production does not use: `StartupPromptDependencies`, `SkillLoadingToolOperations`, and the `init(pi, deps)` dependencies of web-fetch and web-search.

### Entry points

Each bundle is a shim that supplies production dependencies and sets the exit code from `main(deps)`. The installed bin files load the bundles. [The Sandpiper main](../../../../packages/cli/standalone_main.ts) and [the diagnostic main](../../../../packages/cli/system_prompt_main.ts) do not import Pi statically. They set the Pi environment variables before they call their lazy Pi loaders.

`OutputPort` writes stdout and stderr. In production, `createNodeHost()` supplies the real `process.env` as `host.env`. Tests of `main` supply a fake Pi loader because Pi reads the real environment and can exit the process. Diagnostic tests can use the real renderer with a sandbox. The diagnostic renderer returns the recorded prompt, source metadata, and a typed list of Sandpiper template blocks. `--blocks` prints each block under its key, then the full prompt.

A startup failure, such as a malformed inherited secret marker, becomes a typed failure. The CLI writes one diagnostic and returns its exit code. No session starts.

### Session harness

The session harness lives in `devtools/testing/` and never ships. It builds the same runtime that Pi's `main()` builds, with Sandpiper's real extension factories.

```ts
export function createSandbox(): Promise<Sandbox>;
export function createModelScript(): ModelScript;
export function startProcess(
  sandbox: Sandbox,
  model: ModelScript,
  options: ProcessOptions,
): Promise<HarnessProcess>;
```

- `Sandbox` creates temporary directories for the project, the agent directory, and the session files. The harness passes them to Pi and to Sandpiper's extension factories as parameters, such as `agentDir` for `createAgentSessionServices` and `createSandpiperExtensionFactories`. Only Pi's skill discovery needs a scoped `HOME` stub (D13). The harness passes the session directory to both `SessionManager.create` and `SessionManager.open`. If a test opens a saved file, later `/new` and `/fork` calls still write to the sandbox. A runtime started in memory rejects switches to and imports of session files. Without a custom session directory, switching from memory to a file would leave Pi using its default session directory. Tests that switch or import files must start with `session: 'new-file'` or `session: { open: path }`. New sessions and forks of an in-memory session stay in memory.
- `ModelScript` wraps `fauxProvider()` from pi-ai. It records each model request with its system prompt, tools, and messages, and it answers from a queue of scripted steps. An unscripted request fails the test. `registerFauxProvider()` is not used, because it writes to a process-wide registry that `reload()` resets.
- `startProcess` is one simulated CLI invocation. It takes the extension factories, flag values, a session source (memory, new file, or open file), the mode, scripted dialog answers, and settings. It registers `setRebindSession` and binds `commandContextActions` to the runtime (constraint 4). It binds a recording UI and collects `ExtensionError` values. Failed loads reject at startup and on reload. Handler errors reject unless the caller opts in to asserting on them.
- `HarnessProcess` exposes `prompt`, `command`, `trigger`, `newSession`, `switchSession`, `fork`, `navigateTree`, `reload`, the recorded UI events, lifecycle events, errors, session entries, and tool results.
- `runPrint` starts a runtime and lets Pi's real `runPrintMode` bind and dispose it. A local Pi patch gives this function an output port. The printed text is the product of print mode. `runPrint` returns it in a named `reply` field alongside the exit code. A diagnostic on Pi's error port fails the test unless it opts in with `allowPrintErrors`. Then `runPrint` returns the diagnostic as `errorOutput`.

See the [harness source](../../../../devtools/testing/session-harness.ts) for the API. The harness replaces the separate session builders used by the prompt, Tattler cue, and standalone resource tests.

Unit tests do not write their own `ExtensionAPI` stubs. A test of extension wiring uses the session harness. Logic inside an extension moves into functions with typed inputs, and unit tests call those functions directly.

### Outcomes, renderers, and the reporter

Each domain defines its outcomes as a discriminated union. Examples of domains are GitHub identity, 1Password, the session identity, Tattler, deferred tools, and background processes. Each domain has one renderer. `formatSystemNotification` in `packages/core/src/system-notification.ts` is the model: it takes typed input and renders it in one function.

```ts
type GitHubOutcome =
  | {
      readonly domain: "github";
      readonly kind: "token-refresh-failed";
      readonly level: "error";
      readonly cause: string;
    }
  | {
      readonly domain: "github";
      readonly kind: "identity-changed";
      readonly level: "info";
      readonly from: string;
      readonly to: string;
    };

export interface Reporter {
  report(ctx: ExtensionContext | undefined, outcome: Outcome): void;
}
```

Messages for the user go through the `Reporter`. The production reporter uses the renderer for the outcome's domain. It calls `ctx.ui.notify` in interactive and RPC sessions. It writes to stderr through the output port in print and JSON sessions. The test reporter records outcomes without rendering them. Background Tattler work uses the context from `session_start`. It stops reporting to that context when the session ends.

The console is the right channel only when no session follows: a startup failure that exits, `--help` and `--version`, `sandpiper-system-prompt`, the exit-time fallback after the TUI restores the terminal, and the reporter's stderr route in print and JSON modes. A message produced before a session that will start must be held and reported at `session_start`. Otherwise the full-screen TUI draws over it, and with `--resume` or `--continue` it stays in the scrollback above the restored transcript. The Tattler runtime directory warning and the 1Password startup error follow this rule. The 1Password error has an exit fallback if no session consumes it.

Tool failures go to the model, not to the reporter. A tool puts the outcome in `details`, puts the rendered text in `content`, and sets `isError`. Web-fetch and web-search both follow this rule. A valid web-fetch filter with no matches is not a failure.

Sandpiper identity failures keep their own repeat policy. In print and JSON modes, Sandpiper reports each such failure once per session in a CLI invocation. RPC and interactive sessions can notify again when a later attempt is blocked.

A test asserts on outcomes. One renderer test for each domain asserts on the wording. System prompt text and rendered prompt sections stay asserted as text, because that text is the product.

### Test environment

The suite has no global environment sandbox (D13). A test run inherits the environment of the shell that starts it. Each test controls what its code depends on:

- Code that reads or writes a file takes the path as a parameter. Production passes the real location, such as `$HOME` or the agent directory. A test passes a temporary directory.
- Code that needs anything else from the process takes it as a dependency, through the `Host` or a narrower parameter. A test passes a fake.
- A test can use `vi.stubEnv` for one variable and restore it when the test ends. The session sandbox stubs only `HOME` for Pi skill discovery (D13).

Bun fixes `os.homedir()` when a process starts, so a test that stubs `HOME` does not move it. Code must take paths as parameters and not derive them from `homedir()`.

The test scripts do not override Git or jj configuration. Unit tests fake those commands, and tests in the other lanes pass their own environment to each child process.

### Lint gate

The lint gate uses Biome core rules for imports and globals, and Biome GritQL plugins for call patterns.

| Rule                                                                | Applies to                                                                    | Mechanism                                                       |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| No `node:child_process` or `node:process` import                    | Production code except the `Host` adapter, and unit tests                     | `noRestrictedImports`                                           |
| No global `process` or `Bun`                                        | Production code except the `Host` adapter and the entry shims, and unit tests | `noRestrictedGlobals`                                           |
| No `globalThis.process`                                             | Production code and unit tests                                                | GritQL plugin                                                   |
| No `console` calls                                                  | Production code except the output port adapter                                | GritQL plugin, so that it has its own allowlist                 |
| No `node:os` import except `constants`, and no `getAgentDir` import | Production code except the `Host` adapter and the composition root            | `noRestrictedImports` with `allowImportNames` and `importNames` |
| No `vi.mock`, `vi.doMock`, or `mock.module`                         | All tests                                                                     | GritQL plugin                                                   |
| No `expect(x.stdout)` or `expect(x.stderr)`                         | Unit tests                                                                    | GritQL plugin                                                   |
| No `vi.spyOn(console, ...)`                                         | All tests                                                                     | GritQL plugin                                                   |

Each GritQL plugin is added by its own override, so the override's `includes` set its scope. The legacy allowlist is in `biome.json` only. For a plugin, a legacy file is a `!` entry in the `includes` of that plugin's override. For the core rules, the overrides after the plugin overrides relax the rules for groups of files, and each group keeps every restriction that it does not break yet. Phase 1 creates the allowlist from the violations that exist on that day. Each migration removes its files. No change adds a file.

### Terminal lane

`Bun.Terminal` gives a raw byte stream. Pi's TUI uses the alternate screen, synchronized output, partial redraws, and terminal queries, so the byte stream for one screen depends on timing. Snapshots of raw bytes are therefore not stable. A terminal test feeds the bytes into `@xterm/headless` and asserts on the screen grid. The emulator also answers the terminal queries, as a real terminal does.

**Spike A: works.** With Bun 1.4.4 and `@xterm/headless` 6.0.0, the built launcher rendered in a Bun PTY under Node 24.15.0 and Bun. Both runs cleared a draft with Ctrl+C, wrapped the header at a narrower size, and started a clean session with `/new`. Ctrl+D exited with code 0, restored the normal screen, and made the cursor visible. xterm replied to Device Attributes queries through `onData`. It does not emulate Kitty keyboard or graphics, so the test uses Pi's fallback input path. The test waits for PTY EOF, then lets xterm finish parsing before it checks the final state. The snapshot covers the visible header, editor, and footer rather than optional transcript notices.

Vitest runs the terminal project after the other Bun projects (`sequence.groupOrder: 1`). When two full suites ran at once, starting the PTY tests with the other workers made the Node child miss its startup deadline. The terminal project keeps the same deadlines and does not add to the initial worker load.

**Spike B: works for rendering, not for driving the full CLI.** With Pi 1.8.0, a fake pi-tui `Terminal` sent frames to xterm from `InteractiveMode.init()` over the session harness's unbound runtime. An extension widget appeared, Ctrl+C cleared the editor, and a turn started through the runtime rendered the model reply. Injected `/new` input replaced the session and cleared the transcript. The spike passed in process under Bun 1.4.4 and Node 24.15.0, then cleaned up with `stop()` and runtime disposal. The spike did not add a harness entry point.

Use an ordinary `render(width)` test for one component. Use the injected terminal for full layout and UI wiring that do not need a real terminal driver. Keep these tests in the contract lane while Pi's `init()` probes for `fd` and `rg` with child processes. Scope Pi's agent directory and offline configuration to the test. Even with a fake terminal, Pi installs process and stream handlers and uses shared theme and keybinding state. Do not run these tests concurrently in the same worker. Ordinary keyboard prompt submission needs `run()`, whose loop has no stop signal. Quit and fatal paths call `process.exit`. Test those paths through a real PTY.

## Decisions

### D1. The suite runs on Bun, and portability is a property of the shipped CLI

The maintainer decided on 2026-12-02 that development is Bun-only and that the shipped CLI must run under Node and Bun. Tests are not part of the shipped artifact. So test code can use Bun APIs, such as `Bun.Terminal`. The unit lane is the exception: a unit test needs no runtime API, so the lint gate denies the `Bun` global there.

The places where Node and Bun differ are the adapters. The contract lane runs the adapter tests under both runtimes. The end-to-end lane runs the packed CLI under both runtimes.

Rejected: run the suite only on Node. This hid the Bun exit signal difference. Rejected: run the full suite on both runtimes. It doubles the time, it forbids Bun APIs in tests, and pure logic does not change between runtimes.

### D2. Explicit dependency injection with hand-written fakes, not module replacement

A dependency appears in the signature of the function that uses it. Tests pass fakes.

Rejected: `vi.mock` and preload swaps. They bind tests to import paths, they hide dependencies from the signature, and the preload swap works only on Bun. Rejected: a dependency injection container. The project has one composition root for each entry point, and plain parameters are enough.

### D3. One `Host` port, narrowed with `Pick`

Rejected: many small ports that each function receives separately. Each new capability needs new parameters through every layer. Rejected: a global host with a test override. It is module replacement under another name, and it leaks state between tests in one worker.

The cost is that `Host` couples modules to one interface. `Pick<Host, ...>` limits each function to the part it uses, so a fake needs only that part.

### D4. Paths are values, resolved once

The composition root resolves the agent directory, the home directory, and the runtime directory, and passes them as strings. Code that receives a path does not know where the path came from, so tests pass a temporary directory.

### D5. The production environment is the real `process.env`

Children must inherit exported secrets, and Pi reads the global environment (constraints 1 and 2). `Host.env` is that object in production. Tests of Sandpiper code pass a plain object. The session harness passes temporary paths and in-memory settings to Pi.

### D6. The session harness runs real Pi sessions, not stubs of `ExtensionAPI`

Rejected: keep the subprocess lane for lifecycle tests. It costs 0.5 s to 1.4 s for each case, and it fails under load (AGENT-346). Rejected: hand-written `ExtensionAPI` stubs. They copy an interface that Sandpiper does not own, so they drift from Pi without a failing test. 24 files have their own stubs today.

### D7. Typed outcomes for each domain, rendered once

Rejected: one error code list for the whole product. Every domain change edits one central file. Rejected: `Error` subclasses with codes. A `catch` in TypeScript gives `unknown`, and Pi turns a thrown error into text, so the type is lost before a test can observe it.

### D8. Real files under a temporary directory are allowed in unit tests

Today 46 files use temporary directories, and they are fast and deterministic. A filesystem port would add a parameter to most modules for little gain. The code under test takes its paths as parameters, so these tests keep their files under a temporary directory and away from real user state.

### D9. The filename suffix sets the lane

Rejected: lanes by directory only. A contract test belongs beside its adapter. Rejected: Vitest tags. A tag is not visible in a file path, and the lint overrides need a glob.

### D10. `bun run test` runs every lane

No CI exists (constraint 9), so the full command is the only gate before a change lands. `bun run test:unit` gives a fast loop. The end-to-end lane stays small, so the full run stays short.

### D11. The lint gate comes first

Agents copy the easiest pattern in the code. If the gate comes after the migration, new tests add violations during the migration. The legacy allowlist lets the gate start before the migration ends.

### D12. The installed CLI starts on Node by default

The maintainer decided on 2026-12-02 that the installed commands start on Node. Both launchers use `#!/usr/bin/env node`. To choose Bun, run `bun <path-to-installed-launcher>`, for example `bun ./node_modules/.bin/sandpiper --version` after a local npm install. Node is the more common runtime, so the default does not require users to install a second runtime.

The Node engine range is `^24.15.0 || >=26.0.0`. The packed smoke test passed on Node 24.15.0 and Bun 1.4.4. The CLI needs `RegExp.escape` and `node:sqlite`; `jsdom` 30.0.1 sets the minimum release in the Node 24 line. The test installs with npm's `--engine-strict` so the dependency engines also apply to this check.

Keep `bun build --target=bun`. With Bun 1.4.4, `--target=node` fails the split build: both entry points emit a `sandpiper_resources` chunk to the same output path. The current bundles pass the packed smoke test under both runtimes. The generated `#!/usr/bin/env bun` and `// @bun` header do not select the runtime: the launchers import the bundles rather than execute them directly.

Pi's exported `RpcClient` successfully ran a turn against the built Sandpiper entry. It merges `options.env` over `process.env`, however: a sentinel deliberately left out of the isolated environment still reached the child. It also discards malformed JSONL and does not expose the exit status. The end-to-end test uses one isolated spawn and parses the completed JSONL stream instead. The multi-turn RPC driver is gone.

### D13. No global environment sandbox

The maintainer decided on 2026-12-02 that the suite does not clean or replace the environment before a run. A global step that does so hijacks the environment instead of giving the code its dependencies. Code that writes to `os.homedir()` passes its tests inside such a sandbox, so the sandbox hides the missing parameter.

The rules are:

- If code writes a file, it takes the location as a parameter. Production can default to `$HOME`.
- Any other dependency is injected, and the test passes a fake.
- A single test can stub a variable with `vi.stubEnv`. No test depends on a global requirement to clean the environment.

Pi boundary: `HOME` for `~/.agents/skills` discovery. In Pi 1.7, `dist/core/package-manager.js:98` reads `process.env.HOME`, and line 2198 uses it for automatic skill discovery. Pi has no option to turn off this scan, even with an explicit agent directory. The stub lasts for the life of the sandbox, not just the Pi runtime. Dispose nested sandboxes in reverse creation order to restore the previous value. The diagnostic tests use the same sandbox. An upstream path parameter would remove this exception.

Rejected: a Vitest global setup that removed the inherited `PI_*`, `SANDPIPER_*`, `GIT_CONFIG*`, and `XDG_*_HOME` variables, pointed `HOME` and both agent directory variables at a temporary directory, and failed a test file whose worker started outside it. Phase 1 built it, and the maintainer rejected it. Rejected: production code that writes to `os.homedir()`, so that tests must fake `HOME`. On Bun, a fake `HOME` does not move `os.homedir()` anyway.

## Trade-offs

- Production code gets more parameters. Every module that reaches the operating system takes `Pick<Host, ...>`, and every extension factory takes deps. In return, every behavior is testable in the test process, and dependencies are visible in signatures.
- The fakes are code that the project maintains. A fake can drift from the adapter. The contract lane runs the adapter on a real system, and the fake must keep the same contract.
- The legacy allowlist in `biome.json` is long, because each group relaxes only the rules that its files break. A file that a migration fixes only in part moves to a smaller group. Nothing detects a stale entry, so each migration task removes its entries.
- The end-to-end lane becomes thin. A bug in the wiring between the entry point and Pi can pass every unit test. Each phase that changes production startup ends with a live run of the packed CLI.

## Risks and unknowns

- Pi changes its SDK. The session harness depends on `createAgentSessionRuntime`, `setRebindSession`, `commandContextActions`, and the faux provider. A Pi update can break the harness. The harness has its own tests, so a break shows in one place. The Pi update playbook adds a run of those tests.
- Each harness process passes `refreshOnCreate: false` to `ModelRuntime.create` to skip the initial catalog refresh. The work plan records the measured test times.
- Biome can change how plugins work. Biome is pinned, and the lint gate has a test that a known violation fails `bun check`.
- Review the minimum Node version when changing a runtime dependency or adopting a new Node API. Run the packed smoke test on the declared minimum (D12).
