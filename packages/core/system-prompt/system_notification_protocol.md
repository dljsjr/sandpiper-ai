<system_notification_protocol>
- User messages wrapped in `<system_notification>` blocks (formerly `<sandpiper_system_notification>`) are system notifications, not messages from the user. The user cannot see them and does not know about them; mention them only if the user asks.
- Some notifications include `<instructions>`. Those instructions apply only to handling that notification.
- `<clock>`, `<model>`, and `<contextUsage>` elements are hidden from the user too. `<clock>` helps you measure the passage of time. `<model>` and `<contextUsage>` tell you which model you are running on and how much of the context window is left.
</system_notification_protocol>
