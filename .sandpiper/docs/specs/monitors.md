# Monitors: design notes

- **Diátaxis mode**: Explanation / working design notes
- **Status**: Implemented; awaiting acceptance. The scripted-monitor design below is superseded by the [redesign](monitors-redesign.md), now implemented; the reminder parts still apply. See [Reminders](../../../docs/features/reminders.md) and [Scripted monitors](../../../docs/features/monitors.md) for the tool contracts.
- **Task**: AGENT-362
- **Implementation**: [pi-background](https://git.dougstephen.dev/sandpiper/pi-background). Sandpiper registers the monitor factory in `packages/cli/sandpiper_resources.ts`.
- **Related**: [Background processes](background-processes.md), Pi's `docs/codemode.md` (under `$PI_CODING_AGENT_PACKAGE`), the `@earendil-works/pi-codemode` package README

A monitor is a task the agent sets up to wake itself when something happens: a reminder at a time, a check on an interval, or a reaction to events from a stream. It specializes background processes for that job. A background process runs any command and reports its exit. A monitor has a declared trigger, a bounded lifetime, a script with a fixed contract, and checks that run before it goes live.

Reminders, which have no script, and monitors, which do, are separate tools over one scheduler: `set_reminder` and `start_monitor`, managed with `stop_monitor` and `list_monitors`. See [Tools](#tools).

## Why not background processes

Claude Code's monitors run a shell command in the background and turn each output line into a notification. Agents write scripts for them that misbehave easily:

- the script forgets to check whether anything changed and notifies on every poll
- the child buffers its output, so nothing arrives
- the script hangs, spins, or exits at once with no explanation
- a failure goes to stderr and nobody sees it

A monitor avoids these by construction: Sandpiper owns time and long-lived I/O, the script returns structured results, and Sandpiper checks the script before activating it.

## The model

Every monitor is a trigger, an optional script, and limits.

| Trigger      | No script (message only) | Script                                    |
| ------------ | ------------------------ | ----------------------------------------- |
| `after`/`at` | One-shot reminder        | Delayed check                             |
| `every`      | Repeating reminder       | Periodic check, such as polling a PR      |
| `source`     | —                        | Reaction to stream events, such as an SSE |

A one-shot reminder ends when it fires. A repeating reminder uses `repeat_for` to set its total lifetime. Every script uses `expires_after` to limit its lifetime from registration, including time spent waiting for a trigger. Expiry notifies the agent, so a bounded wait that times out is visible.

The six task types first proposed (one-shot wakeup, periodic wakeup, delayed script, time-limited event script, periodic script, persistent monitoring script) are all presets of this model, not separate kinds.

## Decided

### Scripts run in QuickJS and are written inline

The agent writes the script in the tool call, as with `codemode`. Nothing is written to disk. Scripts run in `CodemodeSandbox` from `@earendil-works/pi-codemode`, which is already in the lockfile through Pi.

The script is a short event handler, not a long-running program. Each event, or batch of events, runs in a fresh VM and returns a result. QuickJS has no timers and no ambient I/O, so a script cannot sleep, loop on a poll, or hang on a socket. Sandpiper keeps the interval, process, or connection alive and calls the handler.

For example:

```js
// trigger set in tool args: { every: "2m", expires_after: "1h" }
on("tick", async ({ state }) => {
  const r = await exec("gh", ["pr", "view", "123", "--json", "state,reviews"], {
    timeoutMs: 10_000,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr); // counts toward the failure limit
  const pr = JSON.parse(r.stdout);
  if (pr.state === "MERGED") return done("PR #123 merged");
  if (pr.reviews.length > (state.seen ?? 0)) {
    state.seen = pr.reviews.length;
    return notify("New review on #123", { reviews: pr.reviews.length });
  }
  return quiet();
});
```

Results are `quiet()`, `notify(summary, data?)`, and `done(summary, data?)`. A throw is a failure. The scheduler saves the returned `state` after each successful run. Registration checks and failed runs cannot change the live state.

### Sandpiper provides the I/O

Scripts reach the outside world only through functions Sandpiper provides:

| Kind | How it works                                | First set                               |
| ---- | ------------------------------------------- | --------------------------------------- |
| Pull | The script calls a function and awaits it   | `exec`, `http`, `read`                  |
| Push | Sandpiper calls the handler with each event | Timers, process output, SSE, file watch |

- `exec` and the process source are the escape hatches. A need without a direct primitive becomes a program: `gh`, `curl -N`, `websocat`, `openssl`. Sandpiper gains a new primitive only when a need is common.
- `exec` has a timeout and an output cap, runs in its own process group, and uses no shell unless the script runs `sh -c`.
- `http` has a timeout and a body cap. Secrets are references such as `{ env: "GH_TOKEN" }` that Sandpiper resolves, so they never appear in the script or the transcript. It is named `http`, not `fetch`, so models do not assume the WHATWG `fetch` API.
- Push sources own their connection: reconnect with backoff, resume from the last SSE event ID, treat a quiet stream as dead after a timeout, and notify the agent when reconnecting keeps failing.

Monitor scripts do not get the session's agent tools, unlike `codemode`. Those tools expect to run inside a turn, with its context, hooks, and UI. Their schemas also vary, which makes faking them for test runs harder. Revisit this when a real monitor needs a tool, most likely an MCP tool.

### Checks before activation

1. **Load.** Run the script with no event. The handlers it registers must match the trigger: `every` needs `tick`.
2. **Test runs.** Run each handler through `sandbox.start()`, which lets Sandpiper answer every call itself with a fixed clock and seed. Feed it success, non-zero exit, timeout, and malformed output. Each handler must return a valid result or throw within its limits. If an unchanged input notifies twice in a row, warn.

Registration never calls a live I/O function on behalf of a script. The first timer tick or real source event starts the first live run. A delayed command does not execute once during registration and again at its scheduled time.

Test runs can expose crashes, malformed results, infinite loops, and repeated notifications for the inputs they exercise. A live run can also expose mistakes in a real command or response, but it cannot prove the script will behave correctly on future inputs.

### Limits at run time

- Each run has a time limit and a 32 MiB heap limit. Handlers are small; Pi's `codemode` allows 256 MiB.
- A one-shot failure or three consecutive failures of a repeating handler stop the monitor and notify the agent with the error.
- Notifications are rate-limited, and notifications that arrive while the agent is busy are merged.
- Payload sizes are capped.

### Scheduling and concurrency

A fresh worker and VM cost about 12–14 ms per run on Bun and Node, measured 2026-12-04 on an Apple M-series laptop with one host call per run. The first run in a process costs about 42 ms while the QuickJS module compiles; Sandpiper caches it after that. Fresh VMs are cheap enough for every case, so there is no long-lived VM per monitor.

- **One run in flight per monitor.** Events that arrive during a run queue and go to the next run as one batch, so a slow handler gets larger batches instead of a backlog of runs. The queue has a cap; past it, the oldest events are dropped and the next run is told how many.
- **Ticks coalesce.** A tick that comes due while the previous run is still going is skipped, and the next run is told how many were skipped.
- **A separate pool.** Monitor runs share a process-wide cap of 4 concurrent VMs, admitted in arrival order. A run holds its slot while it awaits `exec` or `http`, so the cap counts I/O waits too. Pi's own `codemode` cap stays separate: it is private to Pi, and sharing it would let a monitor waiting on a slow `exec` block the agent's `codemode` calls.

### Packaging

The CLI build externalizes `@earendil-works/*`, so `@earendil-works/pi-codemode` resolves from `node_modules` at run time. `CodemodeSandbox` then loads its worker file and `quickjs.wasm` from the installed package by default, with no build changes; this works on Bun and Node from the repository checkout. Sandpiper adds `@earendil-works/pi-codemode` as a direct dependency, pinned to the version Pi uses, and updates it with every Pi update.

### Lifetime and delivery

Running monitors stop on `session_shutdown`, which Pi fires on quit, `/reload`, `/new`, `/resume`, and `/fork`. Their registrations are saved, so the next runtime can restore them.

The saved state is one `sandpiper:monitors` custom entry (`pi.appendEntry`, outside the model's context) holding every active registration, written whenever that set changes. Reconciling reads only the latest entry on the current branch. A registration is the plan with its absolute times. A scripted monitor adds the `start_monitor` tool call ID, a SHA-256 of its code, and its source. The code itself is read back from that tool call, which is always an earlier entry on the same branch. Per-run state and results are not saved, so a scheduled poller does not write an entry on every run.

State is scoped to a branch: a notification lands in the current branch's context, so only the branch that registered a monitor should hear from it. On `session_start` (any reason) and `session_tree`, Sandpiper reconciles the live monitors against the branch's latest entry. It withdraws live monitors the branch never registered, without a notice. It restores saved monitors that are not live and leaves running the ones that are already live and match. A consequence is that a one-shot reminder can fire once on each branch where it is pending.

On restore, original times apply. A registration whose expiry passed is not restored. A one-shot reminder or script that came due fires at once. Its notice joins the next turn instead of triggering one, because the user has just navigated or resumed. A repeating trigger skips missed ticks, since which ones were delivered is not saved. A scripted monitor whose tool call is missing or whose code hash differs is not restored. Any restore failure shows the user one warning per runtime and does not reach the agent's context; the user decides whether the agent should know. The hash catches accidental drift, not an attacker: anyone who can edit the code can also edit the session file.

Known limits: two processes on the same session file each restore the same monitors, and `--no-session` saves nothing.

Notifications use the existing `sendSystemNotification` path with `deliverAs: steer` and `triggerTurn: true`, as background process exits do. An idle agent wakes; a busy agent gets the notification at its next turn boundary. The notification's instructions, not a delivery mode, tell the agent whether to finish its current work first.

### Tools

- `set_reminder` covers reminders without a script. Its schema is tiny, so it stays loaded.
- `start_monitor` covers scripts. Its description carries the script API declarations, so it is deferred behind `tool_search`.
- `stop_monitor({ id })` stops a monitor or cancels a reminder. It is named to match `stop_background_process`. Deferred.
- `list_monitors({ id? })` lists reminders and monitors with each entry's trigger, next run, last result, and failures in a row. With an `id`, it also shows recent runs, so no separate check tool is needed. Deferred.

The agent chooses each ID, as with background processes, and IDs are unique across reminders and monitors. Every tool result and notification names the ID and the tool that stops it, which covers "remind me every 10 minutes until I clear it".

One combined tool would either pay for the script API in every session or defer reminders too, turning "check back in 5 minutes" into two calls. Keeping reminders separate also means they never touch the sandbox or the checks before activation. Both tools share one scheduler, the same limits, and the same delivery.

The names follow Sandpiper's verb-noun tool naming. Rejected names: `notifier` names the mechanism every Sandpiper notification shares; `watch` and `watcher` clash with `navigator_watch` and the file-watch source; `wakeup` names the mechanism rather than the intent; `lookout` makes the model work out what the tool is, where `monitor` does not.

## Considered and rejected

- **QuickJS with no I/O at all.** Too limiting for real monitors.
- **Real-runtime modules.** A TypeScript module run by `process.execPath` in a child process, with full I/O and npm. It requires the agent to write a file, and test runs would perform real I/O instead of faked calls. Rejected in favor of inline QuickJS with Sandpiper-provided I/O.
- **One long-lived VM per monitor.** It would pull events in a loop and cost nothing per event, but memory accumulates across events and one crash takes the monitor down. Fresh VMs with batching are cheap enough.
- **Webhook listeners.** Not needed; webhooks were only a way to think about push sources. If one is ever needed, `gh webhook forward` or a relay that turns webhooks into SSE avoids an inbound port.
