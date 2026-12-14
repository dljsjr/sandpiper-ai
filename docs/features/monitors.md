# Scripted monitors

A monitor is a JavaScript module that runs in the background and reports back to the agent. It can start long-running commands and follow their output, chain stages, poll a command or an HTTP endpoint, or follow a file or a server-sent events stream. Only the updates the script sends, its final result, and failures reach the agent, so a quiet monitor costs no tokens. For a wakeup that needs no code, use a [reminder](reminders.md).

## Start a monitor

`start_monitor` takes an `id` and the module's `code`, plus these optional fields:

| Field           | Meaning                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| `expires_after` | Total lifetime from now, such as `2h`. At expiry, `onStop` runs and the monitor ends.                   |
| `cwd`           | Working directory for commands and relative paths. Defaults to the session's directory.                 |
| `restartable`   | Allows running the module again from the start after a restart, when it cannot resume where it stopped. |

IDs are shared with reminders. `start_monitor`, `monitor_api`, `stop_monitor`, and `list_monitors` are found through `tool_search`; loading `start_monitor` also loads `monitor_api`, which answers with the script API's TypeScript declarations, outcomes, limits, and examples.

In the terminal, `start_monitor` shows the highlighted script. If it takes more than ten screen lines, expand the tool output to see the rest (`Ctrl+O` by default).

## Write the module

The default export is the function that runs the monitor. It may be anonymous. Two other exports are optional: `onError(error)` handles an error that escapes the default export, and `onStop(reason)` runs when `stop_monitor` or `expires_after` ends the monitor. No other exports and no imports are allowed.

```js
export default async function () {
  const server = spawn("npm", ["run", "dev"]);
  for await (const line of server.lines) {
    if (line.includes("Listening on")) break; // stop following; the server keeps running
  }
  notify("Server is up, running tests");

  const tests = await exec("npm", ["run", "test:integration"]);
  server.kill();
  return tests.exitCode === 0
    ? "Integration tests passed"
    : fail("Integration tests failed", { tail: tests.stdout.slice(-2000) });
}

export function onError(error) {
  return fail(`Test run broke: ${error.message}`);
}
```

The API is global:

| Function                            | Use                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `spawn(command, args?, options?)`   | Start a process. `lines` yields its output; `exit` resolves to `{ code, signal }`; `kill()` stops it. |
| `exec(command, args?, options?)`    | Run a command to completion and get `stdout`, `stderr`, and `exitCode`.                               |
| `http(url, options?)`, `read(path)` | Make an HTTP request, or read a text file.                                                            |
| `follow(path)`                      | Lines appended to a file, like `tail -f`.                                                             |
| `stream(url, options?)`             | Events from a server-sent events stream.                                                              |
| `sleep(duration)`                   | Wait, for example `sleep("5m")`.                                                                      |
| `poll(interval, fn, options?)`      | Call `fn` every interval until it returns a value.                                                    |
| `notify(summary, data?)`            | Send the agent an update without ending the monitor.                                                  |
| `done(…)`, `fail(…)`                | Return one to end the monitor as completed or failed, with a summary and data.                        |
| `console.log(…)`                    | Write to the monitor's log without notifying.                                                         |

Commands run directly, without a shell; use `exec("sh", ["-c", "…"])` when you need one. Processes run in their own process group and stop when the monitor ends. The process functions work on macOS and Linux only.

### How a monitor ends

The default export's return value decides the outcome. Nothing, a string, `{ summary, data }`, or `done(…)` completes the monitor; `fail(…)` fails it without calling `onError`. An error that escapes the default export, including a rejected promise that nothing awaits, goes to `onError`, whose return value decides the outcome. A throw in any hook fails the monitor. Loading the module and each hook have 10 seconds; the default export has no time limit.

`poll()` retries a failing call: by default, three failures in a row throw the last error. Its `onError` option can return `"retry"`, or `fail(…)` to end the monitor.

## Checks before it starts

Before loading the module, Sandpiper checks its source. It rejects names that do not exist, such as a typo or a Node API like `require` or `setTimeout`, a promise from the API used as if it were the result (`exec(…).stdout`), and the script's own async functions called without `await`. It warns about API calls whose results are ignored. Loading the module then confirms its exports; the API is unavailable while the module loads, so top-level code may only declare things.

## Limits

Sandpiper guards your tokens and your machine, not the script's design. A monitor that waits forever on something quiet costs nothing and can run until you stop it.

- A script that computes without awaiting is paused for part of each second rather than stopped. Monitors share a few worker threads, so while one computes, the others in its worker wait. If Sandpiper needs that worker for more than 2 seconds, for example to stop a monitor, the computing script is stopped.
- A monitor waits on at most 256 calls and keeps at most 64 processes, follows, and streams open at once.
- `exec`, `spawn`, `http`, and `read` are delayed when a monitor keeps calling them back to back. Waits are never delayed.
- A monitor runs at most 8 processes at once, and at most 32 monitors run at once. Each has a 64 MiB heap.
- `exec` keeps the last 256 KiB of each output stream and saves longer output to a file it names. Output a script has not read yet is kept, in a temporary file when it is large.

## Updates

Updates reach the agent in order, at most once per second. While the agent works, they wait for the end of its current turn; between runs, they arrive at once. After you press Esc, waiting updates join your next prompt instead of starting a turn. When one delivery would be too large, the newest updates and the final result appear in full, and the rest are named by count with the path to the monitor's log. The log, in the system temporary directory as `sandpiper-monitor-<id>-log-….jsonl`, holds every update and console line. `list_monitors({ id })` shows recent updates and the log's path.

## Resume after a restart

When the session quits, reloads, resumes, or forks, Sandpiper saves each running monitor's VM in a file beside the session. When the session continues, the monitor resumes where it was waiting, with its variables intact. `sleep`, `follow`, `stream`, `read`, and GET or HEAD requests continue. `exec`, other HTTP methods, and spawned processes report that they were interrupted, so the script's error handling decides what to do next. If no usable snapshot exists, a monitor registered as `restartable` runs again from the start; any other monitor is skipped with a warning to you. Moving to another branch with `/tree` pauses monitors that branch did not start and resumes them when you return. See [Resume, fork, and branch](reminders.md#resume-fork-and-branch) for how branches keep their own set.

## View active monitors and reminders

The row below the editor counts live monitors and reminders. Press `Alt+M` or enter `/monitors` to open the panel with their expiry times, last updates, failing polls, and throttling. Press `Alt+M` again to close it. When the last entry ends, the row disappears and the panel closes.
