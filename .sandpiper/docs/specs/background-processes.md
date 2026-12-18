# Background processes

- **Diátaxis mode**: Reference spec with explanatory notes
- **Status**: Implemented.
- **Implementation**: [pi-background](https://git.dougstephen.dev/sandpiper/pi-background) (`src/process-manager.ts`, `src/background-process-capability.ts`, `src/background-process-tools.ts`, `src/output-buffer.ts`). Hidden notifications use [pi-system-notifications](https://git.dougstephen.dev/sandpiper/pi-system-notifications). Sandpiper registers the factory in `packages/cli/sandpiper_resources.ts`.
- **Related**: [Deferred tools](sandpiper-system-prompt.md#deferred-tools) (why the start and check tools stay loaded), [original design sketch](../../archive/background-process-framework-design-2026-04.md) (archived)

The background-process extension lets the model run long-lived commands, such as dev servers, watchers, and test suites, without blocking the conversation. A Pi tool call returns before the model continues, so a background process has to outlive the tool call that starts it.

## Tools

In Sandpiper, `start_background_process` and `check_background_process` have `direct` exposure. `stop_background_process` is `deferred`: `tool_search` loads it when the model needs it. The standalone Pi entry exposes all three tools directly.

### `start_background_process`

| Parameter | Type     | Required | Description                                                                                                         |
| --------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `id`      | string   | yes      | Identifier for the process. `check_background_process`, `stop_background_process`, and the exit notification use it |
| `command` | string   | yes      | Executable to run. No shell parses it                                                                               |
| `args`    | string[] | no       | Arguments, one per element                                                                                          |
| `cwd`     | string   | no       | Absolute working directory. Default: the session's working directory                                                |

- The process starts with `child_process.spawn()`, the given arguments, Sandpiper's environment, and piped stdin, stdout, and stderr. Nothing is written to stdin.
- On POSIX, the command starts in its own process group. Its descendants join that group unless they start or join a new one.
- The tool returns at once with the PID: `details` is `{ id, pid, status: 'running' }`.
- An `id` remains in use while its process or group is still running. Once the ID is reused, Sandpiper discards the old process's output.
- A command that cannot start, such as a missing executable, still returns a started result, with no PID. Its stderr then holds `spawn error: <message>`, and it exits once, with the negative error number as its exit code: `-2` for a missing executable or working directory, `-13` for a file that is not executable. The model gets one exit notification, and `check_background_process` reports the same code.

### `check_background_process`

| Parameter        | Type    | Required | Description                                                                                            |
| ---------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `id`             | string  | yes      | The process to check                                                                                   |
| `include_stdout` | boolean | no       | Include buffered stdout. Default: false                                                                |
| `include_stderr` | boolean | no       | Include buffered stderr. Default: false                                                                |
| `tail_lines`     | number  | no       | Return only the last N lines of each stream                                                            |
| `clear_buffer`   | boolean | no       | Start a fresh buffer for each returned stream after reading, so the next check shows only newer output |

The result text is `Process "<id>": running` or `exited`, with the PID, then `Exit code: <code>` once the process has exited, then each requested stream with its total line count and size. A stream that outgrew its buffer ends with a note in the `bash` tool's form, `[Showing lines <first>-<last> of <total>. Full output: <path>]`. If the file cannot be saved, the note says `Could not save the full output: <error>` instead of giving a path. `details` is `{ id, pid, running, exitCode, exitSignal }`. The exit fields describe the original command. `running` can stay true after that command exits if the group still has members or the output is still closing. An unknown `id` is an error.

### `stop_background_process`

| Parameter | Type   | Required | Description                                           |
| --------- | ------ | -------- | ----------------------------------------------------- |
| `id`      | string | yes      | The process to stop                                   |
| `signal`  | string | no       | `SIGTERM`, `SIGINT`, or `SIGKILL`. Default: `SIGTERM` |

- The tool sends the signal to the group and waits up to 5 seconds for it to exit. It does not wait for pipes or output files to close. The result reports the signal or exit code of the original command.
- If the group still has members after the wait, the result suggests calling again with `SIGKILL`.
- If the group is already gone, there is nothing to signal. An unknown `id` is an error.
- No exit notification follows a stop the model asked for, even when the process exits after the wait. The tool result already carries the outcome, and a notification would start another run to repeat it.
- `details` is `{ id, pid, running, exitCode, exitSignal }`.

## Exit notification

When the original command exits and its captured output closes during a session, the tool sends a hidden system notification with `deliverAs: "steer"` and `triggerTurn: true`. This reports the command's exit, not the exit of every member of the group. No notification follows a requested stop. A busy session receives the notification as a steering message. An idle session starts a run for it, which carries the Sandpiper prompt like any other run. Pi records the notification in the session.

```text
<system_notification source_type="tool" source_id="background_process">
  <instructions>A background process started with start_background_process completed. Use check_background_process if you need its final output before continuing.</instructions>
  <process id="tests" exitCode="1" exitSignal="null"/>
</system_notification>
```

Both tools carry a guideline that tells the model not to poll in a loop and to wait for the notification.

## Lifecycle

- On `session_shutdown`, the extension removes its exit notifications and sends `SIGTERM` to all managed groups in parallel. After 5 seconds, it sends `SIGKILL` to each remaining group and returns without waiting for output to close.
- Managed groups do not receive the terminal's signals directly. A synchronous exit hook sends `SIGKILL` to remaining groups if the CLI exits before session cleanup completes. This covers explicit exit and unhandled termination signals, but not a signal such as `SIGKILL` that the CLI cannot catch.
- `stop_background_process` targets one group. `ManagedProcess.stop()` signals the group and waits. `ManagedProcess.kill()` signals it without waiting. `stopBackgroundProcess()` in `background-process-capability.ts` also looks up the command by ID.

## Output buffers

Each stream has its own pi-background buffer. It uses Pi's public `truncateTail` helper and does not need a patched export.

- The output is kept exactly as written, blank lines included, until the process's `id` is reused or the session ends.
- A read shows at most the last 2000 lines or 50 KB of a stream. Memory holds a bounded tail of about twice that.
- Once a stream passes either limit, the buffer writes the full stream, from its first byte, to `pi-bg-<id>-<stream>-<random>.log` in the system temporary directory (mode `0600`). It replaces characters other than ASCII letters, digits, `_`, and `-` in the file's ID with `_` and trims it to 40 characters. If writing or closing fails, the tool reports the error instead of a saved path.
- When the process exits, both buffers finish and their files are flushed before the exit handlers run, so the exit notification never points at a partial file.
- `clear_buffer` swaps in an empty buffer, then waits for the old buffer's file to close. The result reports either the saved path or the error. It reports the process status from before the buffer swap, when it took the output.

## `ProcessManager`

`src/process-manager.ts` in pi-background is independent of Pi. `new ProcessManager({ host, createOutputBuffer })` takes a host for process operations and a factory for one buffer per stream. The background-process extension supplies `createBackgroundProcessOutputBuffer` by default.

| Member                                                                  | Meaning                                                                                                                                |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ProcessManager.spawn({ id, command, args, cwd })`                      | Starts a process and returns its `ManagedProcess`. Throws if `id` is running                                                           |
| `ProcessManager.get(id)`                                                | The `ManagedProcess` for `id`, running or exited                                                                                       |
| `ProcessManager.shutdown()`                                             | Stops all groups in parallel, with a `SIGKILL` after the stop grace period if needed                                                   |
| `ManagedProcess.id`, `pid`, `running`, `exitCode`, `exitSignal`, `info` | State. `info` is a plain `ProcessInfo` snapshot                                                                                        |
| `ManagedProcess.onExit(handler)`                                        | Calls `handler(code, signal)` when the process closes or fails to start. Returns a function that removes the handler.                  |
| `ManagedProcess.readStdout(options?)`, `readStderr(options?)`           | `Promise<ProcessOutput>`. `tail` keeps the last N lines of `text`; `clear` swaps in a fresh buffer and waits for the old file to close |
| `ManagedProcess.kill(signal?)`                                          | Sends `signal`, default `SIGTERM`, to the group if it still exists                                                                     |
| `ManagedProcess.stop(signal, timeoutMs)`                                | Signals the group and reports whether it is gone before the wait ends                                                                  |

`ProcessOutput` contains `text`, `totalLines`, `totalBytes`, `truncated`, and optional `fullOutputFile`. The file result is `{ kind: "saved", path }` or `{ kind: "failed", error }`. For a live read without `clear`, a saved path is provisional until the file closes.

`background-process-capability.ts` maps the tool parameters onto these calls without Pi types.

## Known gaps

| Gap         | Notes                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| No restart  | A process that exits stays exited; start the same `id` again. Not planned: AGENT-46 was closed in the 2026-11-19 triage                          |
| No terminal | Pipes, not a PTY. Programs that check for a terminal can behave differently. Not planned: AGENT-65 was closed in the 2026-11-19 triage           |
| One reader  | `clear_buffer` empties the buffer for every later reader. AGENT-47 dropped a broadcast design when its second consumer, Shell Relay, was removed |
| Group only  | Sandpiper cannot signal descendants that leave the group. On non-POSIX systems it signals only the original command.                             |

## Design notes

- Each session, including a `/reload` of the same session, gets its own manager. Process IDs and buffers belong to the session that started them. A new manager makes old processes invisible even if their output is still closing. Process IDs can be reused immediately in the next session.
- The exit notification uses a system notification with `triggerTurn` instead of the original design's `context` injection. A `context` injection waits for the next model call, so an idle agent would not learn of the exit until the user spoke again.
- Both tools stay `direct` rather than `deferred`: Pi lists a tool's guidelines only while the tool is declared, and the guideline to prefer `start_background_process` over `&` or `nohup` steers ordinary coding work.
