# Monitors redesign: design notes

- **Diátaxis mode**: Explanation / working design notes
- **Status**: Agreed with Doug on 2026-12-14; implemented for AGENT-2t5h, awaiting review. Replaces the scripted-monitor model in [Monitors](monitors.md). Reminders do not change. User docs: [Scripted monitors](../../../docs/features/monitors.md).
- **Related**: [Monitors](monitors.md), [Reminders](../../../docs/features/reminders.md), [Compaction and branch summaries](../../../docs/features/summaries.md)

A monitor becomes one long-running async script. Today's model, with one handler per trigger and a fresh VM per run, could not express the work it is most useful for: following a process until a line appears and then moving on, running long stages in sequence, and reporting progress as steps complete. Control flow belongs in the language, not in a scheduler.

## Threat model

Guard against a pathological script only when it spends the user's money or the host's resources:

- **Wallet**: tokens, through agent wake-ups. Paid side effects such as metered APIs are possible but rare and not designed for.
- **Host**: CPU, memory, and processes. Disk use from output files is the cost of business, as it is for Pi's own `bash` and `read`.

A script that runs forever, or never reaches its exit condition, without consuming these is not a failure to guard against. The agent and the user stop it with `stop_monitor`.

The original wish to bound monitor lifetimes was about Claude Code's monitors, which wake the agent with every poll result. Wall-clock runtime costs nothing here: only wake-ups spend tokens, and a quiet script never wakes the agent.

## The script

The tool takes `id`, `code`, an optional `expires_after`, an optional absolute `cwd`, and an optional `restartable` flag for when the monitor cannot resume from a snapshot (see [Durability](#durability)). The code is an ES module:

```js
export default async function () {
  const build = spawn("cargo", ["build", "--release"]);
  for await (const line of build.lines) {
    if (line.startsWith("error")) notify("Build error", { line });
  }
  if ((await build.exit).code !== 0) throw new Error("Build failed");

  const server = spawn("npm", ["run", "dev"]);
  for await (const line of server.lines) {
    if (line.includes("Listening on")) break; // stop following; the server keeps running
  }
  notify("Server is up, running integration tests");

  const tests = await exec("npm", ["run", "test:integration"], {
    timeoutMs: 600_000,
  });
  server.kill();
  return tests.exitCode === 0
    ? "Integration tests passed"
    : fail("Integration tests failed", { log: tests.outputFile });
}

export function onError(error) {
  return fail(`Deploy check failed: ${error.message}`);
}
```

- **Entrypoint**: the default export, which must be a function. It may be anonymous; a name is ignored.
- **Hooks**: optional named exports, `onError` and `onStop`. Any other export rejects the registration.

### API

| Function                                       | Behavior                                                                                                                                                                                                                                             |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spawn(command, args?, options?)`              | Starts a managed process and returns at once with `{ lines, exit, kill() }`. `lines` is an async iterable; `break` stops following without stopping the process. `exit` resolves to `{ code, signal }`.                                              |
| `exec(command, args?, options?)`               | Runs a command to completion. Long timeouts are allowed. Output past the cap spills to a file, and the result names it.                                                                                                                              |
| `http(url, options?)`, `read(path)`            | As today.                                                                                                                                                                                                                                            |
| `follow(path)`                                 | Async iterable of new lines appended to a file, like `tail -f`.                                                                                                                                                                                      |
| `stream(url, options?)`                        | Async iterable of SSE events.                                                                                                                                                                                                                        |
| `sleep(duration)`                              | Resolves after the duration.                                                                                                                                                                                                                         |
| `poll(interval, fn, { onError? })`             | Calls `fn` every `interval`, at least one second, until it returns a value other than `undefined`, and resolves with it. Three failed iterations in a row throw by default. `onError(error, { failures })` returns `'retry'` or a `fail(…)` instead. |
| `notify(summary, data?)`                       | Fire and forget: queues a notice without ending the script.                                                                                                                                                                                          |
| `done(summary, data?)`, `fail(summary, data?)` | Marker values that the entrypoint or `onError` returns.                                                                                                                                                                                              |

Only calls that wait return promises: `exec`, `http`, `read`, `sleep`, `poll`, `handle.exit`, and iterating `lines`, `follow`, or `stream`.

Spawned processes belong to the monitor. They stop when it ends, when it is stopped, and at session end.

### Outcomes

The entrypoint's return value decides how the monitor ends:

| Returned                          | Outcome                                                                 |
| --------------------------------- | ----------------------------------------------------------------------- |
| nothing                           | Completed, with a default summary                                       |
| a string                          | Completed, with that summary                                            |
| `{ summary, data? }` or `done(…)` | Completed                                                               |
| `fail(…)`                         | Failed, without calling `onError`: a deliberate failure is not an error |
| anything else                     | Failed: invalid return value                                            |

Summary and data share `notify`'s size limits.

- **`onError(error)`** runs only for failures that escape the entrypoint: an uncaught throw, or a rejection that nothing awaits. Returning nothing fails the monitor with the original error, `fail(…)` replaces the failure's summary and data, and a string, `{ summary, data }`, or `done(…)` completes the monitor. It cannot resume the entrypoint.
- **`onStop(reason)`** runs when something outside the script ends it: `stop_monitor` or `expires_after`. It does not run at session shutdown, where saved state and restore take over.
- **A throw in any hook, or while loading the module, fails the monitor outright.** No other hook runs. This applies to any hook added later.
- **Loading and every hook have a 10-second deadline.** Only the entrypoint runs without one.

An unawaited rejection is detected at run time. QuickJS reports a rejection with no handler and a handler attached later. The runtime acts only once pending promise work has run, as Node does before it treats a rejection as unhandled.

## Registration

1. **Static checks.** Parse the module on the host with `acorn` and `acorn-walk`, both pure JavaScript with no dependencies, and lint it against the known API instead of a type checker. Reject:
   - names that do not exist, such as typos and Node APIs like `require` or `setTimeout`
   - a promise from the API used as its result, as in `exec(…).stdout`
   - the script's own async functions called as a bare statement
   - export rule violations

   Warn about promise-returning API calls used as bare statements.

2. **Load.** Evaluate the module within the deadline to read its exports. Host calls throw while the module loads, so registration never performs live I/O.

There is no simulated run. A failure in the first live run ends the script and wakes the agent once.

## Guards

| Resource                        | Guard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Memory                          | Many VMs share a small pool of worker threads, and each running monitor costs about 0.8 MB in its worker (measured 2026-12-14 on Node, Apple M-series: 64 parked VMs in one worker took 96 MB, including about 44 MB for the worker and the first VM). A cap on running monitors and a heap limit per VM, 32 to 64 MiB, bound the rest. One worker per VM, as pi-codemode does it, costs about 9 MB each.                                                                              |
| CPU, computing without awaiting | A duty-cycle throttle in the QuickJS interrupt handler: past a time slice, pause the worker thread (for example, run 100 ms and pause 100 ms). Nothing is killed; an accidental infinite loop runs at the reduced rate until stopped.                                                                                                                                                                                                                                                  |
| Host work, a loop that awaits   | Pacing for calls that create work (`exec`, `spawn`, `http`, `read`) with an exponentially weighted moving average of cost per monitor. Each call type has a fixed cost; measured duration is not counted, because a long build is waiting, not host work, and counting it delayed every later stage (found in review). Above the target, the next call is delayed in proportion to the overshoot. Calls that only wait, such as `lines`, `exit`, `sleep`, and `follow`, are not paced. |
| Processes                       | A cap on live child processes per monitor, about 8, plus process-group cleanup.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Output the script does not read | Bounded memory, with the rest spilled to a file that the iterator reads through. The child is never paused.                                                                                                                                                                                                                                                                                                                                                                            |
| Tokens                          | Notifications at most once per second. Notify spam is an accepted risk; the API makes quiet scripts the easy default. Not waking the agent for identical repeated notices is parked.                                                                                                                                                                                                                                                                                                   |

macOS and Linux only, as now: stopping a process tree needs POSIX process groups.

## Notifications

- **Deliver on lifecycle hooks, not idle checks**: at `turn_end` during a run, at `agent_settled` when it ends, at `session_compact` or `session_compact_failed` for manual compaction, and at once between runs. Run state comes from a flag set on `agent_start` and cleared on `agent_settled`. After an aborted run, deliver without starting a turn.
- **One notification per boundary** carries everything waiting, within a size budget. On overflow, the newest notices go inline, final notices always included, and the rest are referenced by path.
- **Every notice goes to the monitor's log file** in the OS temp directory, `sandpiper-monitor-<id>-….jsonl`, through Pi's output-file utility, like other output overflow. No notice is dropped or replaced by key. Exact repeats collapse inline with a count.

## Durability

Monitors resume from VM snapshots (decided with Doug, 2026-12-14).

- **Running set**: the `sandpiper:monitors` entry keeps the running set per branch, as today. Each running monitor's record also names its latest snapshot file and a state file holding the pending calls and handles, both with SHA-256 hashes, and the `quickjs-wasi` version that wrote them.
- **Taking snapshots**: on `session_shutdown`, Sandpiper snapshots each running monitor's VM and writes it, gzipped (about 120 KB), to a file beside the session. Scripts are almost always parked on a host call, which is when a snapshot is valid. A VM that is computing is interrupted after 2 seconds, as above, and has no snapshot. A process that dies without a shutdown, such as from `kill -9`, leaves no snapshot either.
- **Resuming**: restore loads the snapshot into a fresh VM, and the script continues from the `await` it was parked on. The snapshot holds only the VM. The host calls it was waiting on belonged to the old process, so each pending call is replayed or rejected:

  | Pending call                         | On resume                                                                     |
  | ------------------------------------ | ----------------------------------------------------------------------------- |
  | `sleep(…)`, the wait inside `poll()` | Replayed, with the time left until the original deadline                      |
  | `follow(path)`                       | Replayed: the file is reopened at the saved offset                            |
  | `stream(url)`                        | Replayed: reconnects with the last SSE event ID                               |
  | `http` GET or HEAD                   | Replayed                                                                      |
  | `http` with another method           | Rejected: interrupted by restart                                              |
  | `exec(…)`                            | Rejected: the process was stopped at shutdown                                 |
  | a `spawn` handle                     | `exit` resolves with the process killed and `interrupted: true`; `lines` ends |

  A rejection reaches the script like any other error, so its `try`/`catch` or `onError` decides what to do, such as starting the interrupted stage again.

- **Without a usable snapshot**: the file is missing or its hash differs, the `quickjs-wasi` version changed, or no snapshot was taken. In that case, a monitor registered as `restartable` re-runs from the start. Any other monitor is skipped with a warning to the user.
- **`/tree`**: withdrawing a monitor that is not on the new branch keeps a snapshot of its VM in memory, instead of discarding the VM. Returning to the branch resumes it, with pending calls replayed or rejected as above.
- **`/fork`**: the forked session resumes its own copy of the snapshot, so both sessions continue the script, and any side effects happen in both.
- **Final results**: every final result is appended as a `sandpiper:monitor-result` entry with the outcome, summary, data, and notice log path, for the record and for debugging. A result with no delivered notification after it on the branch is delivered after resume, joining the next turn without starting one.

## Runtime host

Run QuickJS through `quickjs-wasi` directly instead of through `@earendil-works/pi-codemode`. Its worker hard-codes the interrupt handler to the cancel check, runs scripts only as async function bodies, and starts one worker per VM. The host needs module evaluation, the throttling interrupt handler, rejection tracking, and many VMs per worker.

A prototype on 2026-12-14 (Node 26, Apple M-series) confirmed each piece:

- **Async host calls.** The host function is fire and forget: it posts the call and returns. The guest keeps a table of pending resolvers and the host settles them by ID. The table lives in VM memory, so it survives snapshots.
- **Module evaluation.** `evalCode(…, EvalFlags.TYPE_MODULE)` resolves to the module's exports, so `default`, `onError`, and `onStop` are read directly.
- **Rejection tracking.** `onUnhandledRejection` reports a rejection without a handler, then again with `isHandled: true` if a handler is attached later.
- **Throttle.** `Atomics.wait` inside the interrupt handler, in a worker, held a busy loop to 0.49 of a core at 100 ms running and 100 ms paused, and to 0.25 at 100 ms and 300 ms. The handler runs roughly every 0.1 ms of computation, about 10,000 calls in 1.2 s, with no measurable overhead.
- **Snapshots.** A VM parked on a host call snapshots in 0.4 ms to 1.44 MB (122 KB gzipped), restores in 0.8 ms, and finishes correctly once the call is settled.
- **Packaging.** The worker is built by its own `bun build` into `dist/`; adding it to the main build would move every output under a shared root. With code splitting, the host code can land in a shared chunk, so the worker cannot be found relative to `import.meta.url`. The host finds it from its own location instead: `dist/monitor-worker.js` when built, the TypeScript source otherwise. This worked when built, run with Node and with Bun, and from source with Bun. Node strips the types when it runs the source worker, but it does not rewrite `.js` import specifiers to `.ts`, so **the worker file must import only Node built-ins and `quickjs-wasi`**. All other logic stays on the main thread. `quickjs-wasi` becomes a direct dependency, pinned to the version pi-codemode uses (3.6.2), so its `quickjs.wasm` resolves in installed packages.

A VM that is computing delays the host replies of other VMs in its worker. Asynchronous work runs in slices, so those VMs wait at most about one slice plus one pause. A synchronous loop never returns to the worker's event loop, so the worker cannot answer at all until it ends. Each worker therefore shares two cells with the main thread: the VM computing now, and a VM to interrupt. A per-worker watchdog interrupts a VM that has computed for 2 seconds while its worker is needed, by other VMs or by a request; disposing the computing VM interrupts it at once. A request still unanswered after 20 seconds replaces the worker and fails its VMs. `console.log` and `notify` are limited to 200 a second per VM after a burst of 1,000; the excess is dropped and counted in the log. Control messages such as `spawn` and `kill` are never dropped.

These carry over: the `exec`, `http`, and `read` implementations; the process, file, and SSE sources, rewrapped as async iterables; durability; the panel and widget, which should also show failing or throttled monitors; and the tools `start_monitor`, `stop_monitor`, and `list_monitors`. The tick and run logic in `monitor-scheduler.ts`, the per-run VM contract in `monitor-vm*`, and the simulated registration runs are replaced.

## API lookup

Keep the script API out of `start_monitor`'s description, which is sent with every request once the tool is loaded, as Pi 1.9.0 did for `codemode` with `api()`. A monitor script runs unattended, so a lookup inside it cannot inform the model. The model looks the API up while writing the script instead:

- **`monitor_api({ query? })`**, a deferred tool. `query` is a function name such as `spawn` or `poll`, a topic (`hooks`, `outcomes`, `limits`, `examples`), a list of these, or free text to search. It answers in compact TypeScript with short notes. Without a query, it returns a one-line index of functions.
- **Activated with `start_monitor`.** Activating `start_monitor` also activates `monitor_api`, so writing a monitor never needs a second `tool_search`.
- **Errors that teach.** When a registration check rejects a call, the error includes that function's signature.

## Guidance

Describe what monitors can do, not when to use them instead of another tool. Before discovery, only the deferred snippet is visible. `tool_search` ranks the name, description, and input schema, so the description should open with prose about capabilities, then give the module rules, a one-line index of functions, and a pointer to `monitor_api` for signatures. The public docs page leads the same way.
