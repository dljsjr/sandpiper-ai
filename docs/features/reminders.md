# Reminders

A reminder wakes the agent at a time you choose. It runs no command. For a wakeup based on a check or an event, use a [scripted monitor](monitors.md). For example, ask: “In five minutes, check whether the credential refresh took effect.” The agent can set the reminder and keep working without polling.

## Set a reminder

`set_reminder` takes an ID, a deadline, an optional message, and one of these time fields:

| Field   | When the agent wakes                                                            |
| ------- | ------------------------------------------------------------------------------- |
| `after` | Once, after a delay such as `5m`                                                |
| `at`    | Once, at an ISO timestamp with a time zone, such as `2026-12-10T09:00:00-06:00` |
| `every` | After each interval, such as `10m`, until cancellation or expiry                |

For example, this tool call sets the five-minute reminder:

```json
{
  "id": "credential-refresh",
  "after": "5m",
  "deadline": "5m",
  "message": "Check whether the credential refresh took effect."
}
```

Durations use a positive whole number and one unit: `ms`, `s`, `m`, `h`, or `d`. Repeating reminders have a minimum interval of one second. The deadline is a duration from registration, not a calendar time. It cannot precede the first reminder. A one-time reminder completes when it fires. A repeating reminder also tells the agent when it expires.

## Inspect or cancel a reminder

The [monitor panel](monitors.md#view-active-monitors-and-reminders) shows when each pending reminder will fire.

`list_monitors` lists active and recently finished reminders. Pass an `id` to see the recent events for one reminder. `stop_monitor` cancels an active reminder by ID. An active ID cannot be reused.

If the agent is busy, Sandpiper groups nearby reminders into one notification. A notification does not interrupt a tool call already in progress. Quitting, reloading, starting a new session, resuming a session, or forking clears the reminders. Compaction and navigation in the session tree leave them running.
