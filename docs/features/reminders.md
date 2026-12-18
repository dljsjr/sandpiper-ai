# Reminders

A reminder wakes the agent at a time you choose. It runs no command. For a wakeup based on a check or an event, use a [scripted monitor](monitors.md). For example, ask: “In five minutes, check whether the credential refresh took effect.” The agent can set the reminder and keep working without polling.

Sandpiper bundles reminders and scripted monitors from [pi-background](https://git.dougstephen.dev/sandpiper/pi-background).

## Set a reminder

`set_reminder` takes an ID, an optional message, and one of these schedules:

| Field   | When the agent wakes                                                            |
| ------- | ------------------------------------------------------------------------------- |
| `after` | Once, after a delay such as `5m`                                                |
| `at`    | Once, at an ISO timestamp with a time zone, such as `2026-12-10T09:00:00-06:00` |
| `every` | After each interval, such as `10m`, for the duration set by `repeat_for`        |

For example, this tool call sets the five-minute reminder:

```json
{
  "id": "credential-refresh",
  "after": "5m",
  "message": "Check whether the credential refresh took effect."
}
```

Durations use a positive whole number and one unit: `ms`, `s`, `m`, `h`, or `d`. A one-time reminder completes when it fires. Omit `repeat_for` with `after` or `at`.

For a repeating reminder, set `every` to an interval of at least one second and set `repeat_for` to the total duration from now. For example, `every: "10m"` with `repeat_for: "1h"` repeats for one hour. The total duration must be at least as long as the interval. The agent also gets a notification when the reminder expires.

## Inspect or cancel a reminder

The [monitor panel](monitors.md#view-active-monitors-and-reminders) shows when each pending reminder will fire.

`list_monitors` lists active and recently finished reminders. Pass an `id` to see the recent events for one reminder. `stop_monitor` cancels an active reminder by ID. An active ID cannot be reused.

If the agent is busy, Sandpiper groups nearby reminders into one notification. A notification does not interrupt a tool call already in progress.

## Resume, fork, and branch

Sandpiper saves the pending reminders and monitors in the session, outside the model's context. Each branch of the session tree has its own set: the reminders the agent registered on that branch and has not yet seen fire or stopped.

- **Reload, resume, or fork** restores the saved set of the branch you continue from. A new session starts with none.
- **`/tree`** makes the running set match the branch you move to. Reminders registered only on another branch stop; reminders saved on the new branch start again. A reminder that fired on one branch still fires on another branch where it is pending.
- **Times keep their original meaning.** A one-time reminder that came due while it was not running fires as soon as it is restored. Its notification joins the agent's next turn instead of starting one. A repeating reminder skips the intervals it missed and continues on its schedule.

If Sandpiper cannot restore a reminder or monitor, for example because it expired while it was not running, it skips it and shows you a warning. The agent is not told. Compaction does not affect the saved set.
