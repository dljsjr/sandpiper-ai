# Scripted monitors

A monitor runs a JavaScript handler on a timer or when a source produces events. It can wake the agent without keeping an agent turn open. For a wakeup that needs no code, use a [reminder](reminders.md).

## Registration

`start_monitor` takes an `id`, `expires_after`, inline `code`, and exactly one trigger. IDs are shared with reminders. `start_monitor`, `stop_monitor`, and `list_monitors` are available through `tool_search`.

In the terminal, `start_monitor` shows the highlighted script and whether registration succeeded. If the script takes more than ten screen lines, expand the tool output to see the rest (`Ctrl+O` by default).

| Trigger                                       | Handler | Input                                           |
| --------------------------------------------- | ------- | ----------------------------------------------- |
| `after` or `at`                               | `tick`  | One run after a delay or at an absolute time    |
| `every`                                       | `tick`  | Repeated runs, at least one second apart        |
| `source: { type: "process", command, args? }` | `event` | Lines of standard output and standard error     |
| `source: { type: "file", path }`              | `event` | File change or rename events, not file contents |
| `source: { type: "sse", url, headers? }`      | `event` | Events from a server-sent events (SSE) stream   |

Durations use one positive integer and `ms`, `s`, `m`, `h`, or `d`. `at` takes an ISO timestamp with a time zone.

`expires_after` limits the monitor's total lifetime from registration, not each run. It includes the wait for the first trigger. For example, a check with `after: "5m"` can use `expires_after: "6m"`. If no event arrives, the monitor still expires.

Registration checks the handler with simulated inputs and simulated I/O. It never calls the handler with live I/O. The first timer tick or real event starts the first live run. A malformed return value rejects registration. A handler that throws on simulated I/O can still register with a warning: a real file or service can return a different result.

### Source behavior

A process source runs a command directly in the registration directory and reads both output streams. On POSIX systems, Sandpiper stops the process group when the monitor ends. The process source and `exec` are unavailable on Windows, where Sandpiper cannot stop a whole process group. Each output line is limited to 16 KiB.

A file source watches an existing regular file. It keeps watching the path if another file replaces it. An event gives the absolute path and a `change` or `rename` type.

An SSE source requests `text/event-stream`. When the connection drops or sends no bytes for 30 seconds, it retries up to three times with backoff and the last event ID. An HTTP 204 response ends the source. Each line is limited to 16 KiB and each event's data to 64 KiB.

## Handlers

The following `code` for an `every: "1m"` monitor wakes the agent when a build reports a different status:

```js
on("tick", async ({ state }) => {
  const { status } = JSON.parse(await read("build/status.json"));
  if (typeof status !== "string") throw new Error("Missing build status");
  if (status === state.previous) return quiet();
  state.previous = status;
  return status === "complete"
    ? done("Build complete")
    : notify("Build status changed", { status });
});
```

Each run gets a fresh QuickJS virtual machine. `state` is a small JSON object that persists between successful runs of this monitor. Timers provide `scheduledAtMs` and `missedTicks`. Event handlers receive an `events` array and a `dropped` count. Sandpiper runs one handler at a time per monitor. Missed ticks do not start parallel runs. If events arrive during a run, the next run gets a batch. When the queue fills, the oldest events are dropped.

Return `quiet()` for no notification, `notify(summary, data?)` for a notification, or `done(summary, data?)` to notify and stop. `data` is JSON. A one-shot check or a source reaching end-of-stream reports completion even if its last result was quiet. A one-shot failure, three consecutive failures of a repeating handler, or a terminal source error stops the monitor and wakes the agent. `list_monitors({ id })` shows the last result, consecutive failures, and recent runs. `stop_monitor({ id })` cancels the handler, its timer, and its event source.

## View active monitors and reminders

The row below the editor counts live monitors and reminders. Press `Alt+M` or enter `/monitors` to open the panel with their schedules, expiry times, and last results. Press `Alt+M` again to close it. When the last entry ends, the row disappears and the panel closes.

## I/O

Scripts do not have Node APIs, timers, or access to agent or MCP tools. Sandpiper provides these functions:

| Function                         | Result                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `exec(command, args?, options?)` | An exit code, `stdout`, and `stderr`. The command runs directly, without an implicit shell. |
| `http(url, options?)`            | HTTP status and UTF-8 `body`. Use `JSON.parse(body)` for JSON. Redirects are not followed.  |
| `read(path)`                     | UTF-8 text from a regular file                                                              |

Each I/O result is limited to 256 KiB. For `exec`, that limit includes both output streams. The default I/O timeout is 10 seconds; `exec` and `http` accept `timeoutMs` up to 30 seconds. State and result each have a 16 KiB JSON limit. Keep `summary` to 1,024 characters or fewer. Sandpiper groups notifications while the agent is busy. A large result is delivered intact in its own batch if it does not fit with the others.

Relative paths use the session working directory at registration. A command runs with the agent's OS permissions: the sandbox limits the JavaScript, not what an executable can do. Prefer read-only checks. Do not put credentials in scripts, arguments, state, or notifications. In HTTP and SSE headers, use references such as `{ "Authorization": { "env": "TOKEN", "prefix": "Bearer " } }` instead of copying a token into the tool call.

Monitors are saved and restored with the session the same way as [reminders](reminders.md#resume-fork-and-branch). A restored monitor runs its code from the `start_monitor` call that registered it, checked against a hash saved at registration; if the code changed, Sandpiper does not restore it. A restored monitor starts with empty `state` and passes the checks before activation again. Relative paths use the session working directory at the time of the restore.
