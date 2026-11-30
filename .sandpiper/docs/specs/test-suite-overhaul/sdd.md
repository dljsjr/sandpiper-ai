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
2. Pi reads and writes the global `process.env`. `getAgentDir()` reads it on every call, `applyAgentDirArg` writes it, and `pi.main` can call `process.exit`. A test of `main(deps)` must replace the Pi surface. A session harness test must stub the environment variables that Pi reads.
3. Pi's SDK can run sessions in the test process with no child process. The parts are `createAgentSessionServices`, `createAgentSessionFromServices`, `createAgentSessionRuntime`, `SessionManager`, `SettingsManager.inMemory`, inline extension factories, `extensionFlagValues`, and the faux provider from pi-ai. A spike reproduced AGENT-346 cases in about 50 ms. The subprocess file takes 13.8 s.
4. A host of the Pi runtime must register `setRebindSession`, or a replaced session gets no `session_start`. It must also bind `commandContextActions`, or `ctx.newSession`, `switchSession`, `navigateTree`, `fork`, and `reload` do nothing.
5. `runPrintMode` runs in the test process. `runRpcMode` does not, because it takes over stdin and stdout and calls `process.exit`.
6. Product code uses no Bun APIs. The bundle in `dist/` runs under Node 26 with output identical to Bun. Only the `#!/usr/bin/env bun` shebangs and the `engines` field point users to Bun. D12 changes the default to Node.
7. Two modules use local variables named `process`. A text search for `process.` gives false results, so the lint gate must resolve globals. Biome's `noRestrictedGlobals` does this. A spike on Biome 2.5.13 showed that it ignores a shadowed `process` parameter.
8. Biome overrides can turn rules off for single files. Biome GritQL plugins ignore overrides, but a plugin can filter on `$filename`. A spike showed both.
9. No CI exists. `bun run test` is the only full gate.

## Test lanes

The filename suffix sets the lane. Vitest projects and lint overrides select files by suffix.

| Lane       | Suffix               | Can touch                                                                                | Cannot touch                                                                         | Runtime                          |
| ---------- | -------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------- |
| Unit       | `*.test.ts`          | Fakes, the session harness, and real files under a temporary directory from test support | Child processes, module replacement, real user state, stdout and stderr of a process | Bun                              |
| Contract   | `*.contract.test.ts` | Real child processes, real sockets, and real binaries such as `git` and `jj`             | Module replacement, real user state                                                  | Bun and Node                     |
| End-to-end | `*.e2e.test.ts`      | The real CLI as a child process, through the isolated spawn helpers                      | Module replacement, real user state                                                  | Bun, and Node for the packed CLI |
| Terminal   | `*.pty.test.ts`      | The real CLI in a pseudo-terminal, with a terminal emulator that gives a screen grid     | Module replacement, real user state                                                  | Bun only                         |

A unit test asserts on outcomes and typed state. A contract test proves that an adapter keeps its port's contract on a real system. An end-to-end test proves something that only a real process shows, such as flag parsing, exit status, environment inheritance, or cleanup at process exit. A terminal test proves something that only a real terminal shows, such as the startup screen, a key binding, a resize, or the terminal state after exit.

An end-to-end test does not repeat a unit test. If an end-to-end test seems to need the assertions of a unit test, the boundary between them is wrong. Fix the boundary.

`bun run test` builds `dist/` and runs every lane. It also runs the contract lane a second time under Node. `bun run test:unit` runs only the unit lane, for the inner loop of development.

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

`createNodeHost()` is the adapter. It uses only APIs that Node and Bun both provide. Its contract tests run under both runtimes. They cover the cases where the runtimes differ, such as the exit signal of a process that cannot start.

`run` replaces the two runner shapes that exist today: `runCommand` in `packages/core/src/version-control.ts` and `RenderTools.run` in `extensions/web-fetch/src/render.ts`. `spawn` replaces the direct `spawn` call in `ProcessManager`.

`createTestHost()` is the fake. It lives in test support. It has an in-memory environment, a clock that the test sets, recorded exit handlers, a recorded exit code, a `fetch` that routes to handlers in the test, and a command table that maps a command and its arguments to a `RunResult`. An unexpected command fails the test.

Paths that Sandpiper derives, such as the agent directory and the Tattler runtime directory, are values. The composition root resolves them once and passes them on. Code does not call `getAgentDir()` or `homedir()`.

### Composition root and per-process state

`createSandpiperExtensionFactories(deps)` is the composition root for extensions. It takes the `Host`, the agent directory, and the objects that the CLI shares with extensions, such as the 1Password startup object. It creates the per-process state once, and the factories close over it. Pi runs inline factories again on `/reload`, so state that must survive a reload lives in this per-process state, not in a factory.

```ts
export interface SandpiperExtensionDeps {
  readonly host: Host;
  readonly agentDir: string;
  readonly onePassword: OnePasswordStartup;
  readonly reporter: Reporter;
}

export function createSandpiperExtensionFactories(
  deps: SandpiperExtensionDeps,
): InlineExtension[];
```

These module-level states move into per-process state:

- `identityFlags` in `extensions/system/extension-factories.ts:26`
- `onePasswordStartup` in `extensions/onepassword/startup.ts:115`
- the GitHub identity cache in `extensions/github/index.ts:46`
- `keyDirectories` and its exit listener in `extensions/github/vcs.ts:27`
- the Tattler server, endpoint, and watchers in `extensions/tattler/index.ts:49-52,84`

Caches that hold no per-process meaning, such as the Turndown service and the llms.txt probe cache, can stay.

The composition root also passes the seams that exist today on inner functions and that production does not use: `StartupPromptDependencies`, `SkillLoadingToolOperations`, and the `init(pi, deps)` dependencies of web-fetch and web-search.

### Entry points

Each CLI entry point becomes `main(deps): Promise<number>` in a module that does not import Pi statically. Pi must load after Sandpiper sets the Pi environment variables. The bin files and the bundle entries become shims:

```ts
process.exitCode = await main(createStandaloneDeps());
```

```ts
export interface StandaloneDeps {
  readonly host: Host;
  readonly output: OutputPort;
  readonly loadPi: () => Promise<PiCliSurface>; // the parts of Pi that main calls
  readonly onePassword: OnePasswordStartup;
  readonly createExtensionFactories: (
    deps: SandpiperExtensionDeps,
  ) => InlineExtension[];
}
```

`OutputPort` writes stdout and stderr. Only entry points use it. In production, `host` is `createNodeHost()`, so `host.env` is the real `process.env`. Tests of `main` give a fake `loadPi`, because Pi reads the global environment (constraint 2). The `sandpiper-system-prompt` entry renders the prompt in the test process already, so its `main` tests can use the real renderer with a sandboxed agent directory.

A startup failure becomes an outcome and an exit code. Today an invalid secret marker throws out of the top level of `sandpiper_standalone.ts` with a stack trace.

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

- `Sandbox` creates temporary directories and stubs `HOME`, both agent directory variables, and `XDG_RUNTIME_DIR`. It restores them and `process.exitCode` on dispose.
- `ModelScript` wraps `fauxProvider()` from pi-ai. It records each model request with its system prompt, tools, and messages, and it answers from a queue of scripted steps. An unscripted request fails the test. `registerFauxProvider()` is not used, because it writes to a process-wide registry that `reload()` resets.
- `startProcess` is one simulated CLI invocation. It takes the extension factories, flag values, a session source (memory, new file, or open file), the mode, scripted dialog answers, and settings. It registers `setRebindSession` and binds `commandContextActions` to the runtime (constraint 4). It binds a recording UI and collects `ExtensionError` values.
- `HarnessProcess` exposes `prompt`, `command`, `trigger`, `newSession`, `switchSession`, `fork`, `navigateTree`, `reload`, the recorded UI events, lifecycle events, errors, session entries, tool results, and `print()`. `print()` runs Pi's real `runPrintMode` over the runtime and returns the exit code and the printed reply. Print mode is the one place where the printed text is the product, so `print()` returns it as a named `reply` field, not as process output.

The full API sketch is in `harness.md` section 4. The harness replaces `extensions/system/prompt-recording-harness.ts`, the session builder in `extensions/tattler/tattler-pending-cue.session.test.ts`, and the session builder in `packages/cli/standalone_resource_discovery.test.ts`.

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

Messages for the user go through the `Reporter`. The production reporter renders the outcome with the renderer of its domain. If the context has a UI, it calls `ctx.ui.notify`. If not, it writes to stderr through the output port. The test reporter records the outcomes. Today, 1Password startup errors reach the user by three different paths, and Tattler writes nine `console` messages that can corrupt the terminal UI. The reporter replaces these paths.

Tool failures go to the model, not to the user. A tool puts the outcome in `details`, puts the rendered text in `content`, and sets `isError`. Web-fetch and web-search return failures without `isError` today. That is a product bug, and this work fixes it.

A test asserts on outcomes. One renderer test for each domain asserts on the wording. System prompt text and rendered prompt sections stay asserted as text, because that text is the product.

### Test environment

A Vitest setup file runs before every test file in every lane. It removes all `PI_*` and `SANDPIPER_*` variables, and it points `HOME`, `PI_CODING_AGENT_DIR`, `SANDPIPER_CODING_AGENT_DIR`, and `XDG_RUNTIME_DIR` at a temporary directory for the worker. Today the in-process tests stub only `PI_CODING_AGENT_DIR` and `HOME`. When Vitest starts inside a Sandpiper session, Pi resolves the agent directory from `SANDPIPER_CODING_AGENT_DIR`, so only the `HOME` stub keeps those tests out of `~/.sandpiper`. The setup file also makes a run inside an agent session the same as a run in a plain terminal.

### Lint gate

The lint gate uses Biome core rules for imports and globals, and Biome GritQL plugins for call patterns.

| Rule                                             | Applies to                                                                                        | Mechanism                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- | --------------------------------------- |
| No `node:child_process`                          | Production code except the `Host` adapter, and unit tests                                         | `noRestrictedImports`                   |
| No global `process`                              | Production code except the `Host` adapter and the entry shims, and unit tests except test support | `noRestrictedGlobals`                   |
| No global `console`                              | Production code except the output port adapter                                                    | `noRestrictedGlobals`                   |
| No `homedir`, `tmpdir`, or `getAgentDir` imports | Production code except the `Host` adapter and the composition root                                | `noRestrictedImports` with import names |
| No `vi.mock`, `vi.doMock`, or `mock.module`      | All tests                                                                                         | GritQL plugin                           |
| No `Bun.spawn` or `Bun.spawnSync`                | Unit tests                                                                                        | GritQL plugin                           |
| No `expect(x.stdout)` or `expect(x.stderr)`      | Unit tests                                                                                        | GritQL plugin                           |
| No `vi.spyOn(console, ...)`                      | All tests                                                                                         | GritQL plugin                           |

The legacy allowlist has two parts. Biome `overrides` turn core rules off for single files. Each GritQL plugin excludes the same files by `$filename`. Phase 1 creates the allowlist from the violations that exist on that day. Each migration removes its files. No change adds a file.

### Terminal lane

`Bun.Terminal` gives a raw byte stream. Pi's TUI uses the alternate screen, synchronized output, partial redraws, and terminal queries, so the byte stream for one screen depends on timing. Snapshots of raw bytes are therefore not stable. A terminal test feeds the bytes into `@xterm/headless` and asserts on the screen grid. The emulator also answers the terminal queries, as a real terminal does.

Most UI assertions do not need this lane. A component test calls `render(width)` and asserts on the lines, as `extensions/system/startup-header.test.ts` does today. Pi's `InteractiveMode` accepts an injected `Terminal`, which can give screen tests of the full interactive mode inside the test process. Phase 7 tests this option with a spike before the lane gets more than a few tests.

## Decisions

### D1. The suite runs on Bun, and portability is a property of the shipped CLI

The maintainer decided on 2026-12-02 that development is Bun-only and that the shipped CLI must run under Node and Bun. Tests are not part of the shipped artifact. So test code can use Bun APIs, such as `Bun.Terminal`.

The places where Node and Bun differ are the adapters. The contract lane runs the adapter tests under both runtimes. The end-to-end lane runs the packed CLI under both runtimes.

Rejected: keep the suite on Node. It tests a runtime that the product does not ship on, and it hid the exit signal difference. Rejected: run the full suite on both runtimes. It doubles the time, it forbids Bun APIs in tests, and pure logic does not change between runtimes.

### D2. Explicit dependency injection with hand-written fakes, not module replacement

A dependency appears in the signature of the function that uses it. Tests pass fakes.

Rejected: `vi.mock` and preload swaps. They bind tests to import paths, they hide dependencies from the signature, and the preload swap works only on Bun. Rejected: a dependency injection container. The project has one composition root for each entry point, and plain parameters are enough.

### D3. One `Host` port, narrowed with `Pick`

Rejected: many small ports that each function receives separately. Each new capability needs new parameters through every layer. Rejected: a global host with a test override. It is module replacement under another name, and it leaks state between tests in one worker.

The cost is that `Host` couples modules to one interface. `Pick<Host, ...>` limits each function to the part it uses, so a fake needs only that part.

### D4. Paths are values, resolved once

The composition root resolves the agent directory, the home directory, and the runtime directory, and passes them as strings. Code that receives a path does not know where the path came from, so tests pass a temporary directory.

### D5. The production environment is the real `process.env`

Children must inherit exported secrets, and Pi reads the global environment (constraints 1 and 2). `Host.env` is that object in production. Tests of Sandpiper code pass a plain object. Session harness tests stub the variables that Pi reads, through the sandbox.

### D6. The session harness runs real Pi sessions, not stubs of `ExtensionAPI`

Rejected: keep the subprocess lane for lifecycle tests. It costs 0.5 s to 1.4 s for each case, and it fails under load (AGENT-346). Rejected: hand-written `ExtensionAPI` stubs. They copy an interface that Sandpiper does not own, so they drift from Pi without a failing test. 24 files have their own stubs today.

### D7. Typed outcomes for each domain, rendered once

Rejected: one error code list for the whole product. Every domain change edits one central file. Rejected: `Error` subclasses with codes. A `catch` in TypeScript gives `unknown`, and Pi turns a thrown error into text, so the type is lost before a test can observe it.

### D8. Real files under a temporary directory are allowed in unit tests

Today 46 files use temporary directories, and they are fast and deterministic. A filesystem port would add a parameter to most modules for little gain. The setup file and the sandbox keep these tests away from real user state.

### D9. The filename suffix sets the lane

Rejected: lanes by directory only. A contract test belongs beside its adapter. Rejected: Vitest tags. A tag is not visible in a file path, and the lint overrides need a glob.

### D10. `bun run test` runs every lane

No CI exists (constraint 9), so the full command is the only gate before a change lands. `bun run test:unit` gives a fast loop. The end-to-end lane stays small, so the full run stays short.

### D11. The lint gate comes first

Agents copy the easiest pattern in the code. If the gate comes after the migration, new tests add violations during the migration. The legacy allowlist lets the gate start before the migration ends.

### D12. The installed CLI starts on Node by default

The maintainer decided on 2026-12-02 that the installed `sandpiper` command starts on Node. A user who wants Bun runs the CLI through Bun, for example with `bun run --bun`. Today the shebang is `#!/usr/bin/env bun`, so the installed command runs only where Bun is installed.

Node is the more common runtime, so a Node default makes the CLI work on more machines without a second runtime. Bun stays available to users who choose it.

## Trade-offs

- Production code gets more parameters. Every module that reaches the operating system takes `Pick<Host, ...>`, and every extension factory takes deps. In return, every behavior is testable in the test process, and dependencies are visible in signatures.
- The fakes are code that the project maintains. A fake can drift from the adapter. The contract lane runs the adapter on a real system, and the fake must keep the same contract.
- The legacy allowlist is in two places: Biome overrides and GritQL filename filters. They can drift. Each migration task removes a file from both.
- The end-to-end lane becomes thin. A bug in the wiring between the entry point and Pi can pass every unit test. Each phase that changes production startup ends with a live run of the packed CLI.

## Risks and unknowns

- Pi changes its SDK. The session harness depends on `createAgentSessionRuntime`, `setRebindSession`, `commandContextActions`, and the faux provider. A Pi update can break the harness. The harness has its own tests, so a break shows in one place. The Pi update playbook adds a run of those tests.
- `InteractiveMode` with an injected `Terminal` still touches `process.stdout` and `process.stdin`, and it has six `process.exit` calls. The Phase 7 spike finds out if it is usable.
- `@xterm/headless` is not tested under Bun. The Phase 7 spike tests it.
- `ModelRuntime.create({ refreshOnCreate: false })` for each sandbox is expected to keep the setup of a harness process to a few milliseconds. This is not measured yet.
- Biome can change how plugins work. Biome is pinned, and the lint gate has a test that a known violation fails `bun check`.
- The minimum Node version is probably 24, because the code uses `RegExp.escape`. This is not tested. Phase 6 tests it.
