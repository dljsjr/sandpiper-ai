# Extensions

Sandpiper bundles seven Pi packages and wires them into the CLI through [its resource adapter](../packages/cli/sandpiper_resources.ts). You do not need to install these packages in Sandpiper. Do not add them to Sandpiper's `packages` settings or load their standalone entrypoints with `--extension`: the same tools and hooks would register twice.

## Bundled packages

| Package                                                                            | Capabilities                                                                                                                  |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [pi-session](https://git.dougstephen.dev/sandpiper/pi-session)                     | Clock and context notices, [compaction and branch summaries](../docs/features/summaries.md), and the `skill` and `done` tools |
| [pi-web](https://git.dougstephen.dev/sandpiper/pi-web)                             | [Web fetch](web-fetch/README.md), [web search](web-search/README.md), and optional Lightpanda and Obscura renderers           |
| [pi-background](https://git.dougstephen.dev/sandpiper/pi-background)               | Background processes, [reminders](../docs/features/reminders.md), and [scripted monitors](../docs/features/monitors.md)       |
| [pi-autotoon](https://git.dougstephen.dev/sandpiper/pi-autotoon)                   | [AutoTOON](../docs/features/autotoon.md) conversion of JSON tool results                                                      |
| [pi-tattler](https://git.dougstephen.dev/sandpiper/pi-tattler)                     | Peer discovery, messages, and a pending inbox                                                                                 |
| [pi-identity](https://git.dougstephen.dev/sandpiper/pi-identity)                   | `--identity` text or file overrides and session persistence                                                                   |
| [pi-system-prompt-ext](https://git.dougstephen.dev/sandpiper/pi-system-prompt-ext) | System prompt composition, cross-extension contributions, and inspection hooks                                                |

[pi-system-notifications](https://git.dougstephen.dev/sandpiper/pi-system-notifications) is a shared library, not an extension. Extensions use it to format and deliver hidden messages. Pi saves those messages in the session file. Sandpiper owns the notification instructions in its system prompt. It recognizes the current `<system_notification>` tag and the legacy `<sandpiper_system_notification>` tag.

## Use these packages in stock Pi

Install just the package you want. For example, to install session tools:

```sh
pi install git:https://git.dougstephen.dev/git/sandpiper/pi-session
```

To load only the clock and summaries, replace that package's entry in your Pi `settings.json` with:

```json
{
  "source": "git:https://git.dougstephen.dev/git/sandpiper/pi-session",
  "extensions": ["clock-extension.ts", "session-summaries-extension.ts"]
}
```

Use `pi config` or Pi's native package resource filters to select entries. Each package README lists the paths. Standalone tool entries expose their tools directly. In Sandpiper, web, Tattler, and some background tools load through Pi's `tool_search` when needed.

In stock Pi, `pi-identity` adds identity text from `--identity` or optional personality files in the Pi agent directory. `pi-system-prompt-ext` adds the `USER.md` profile, environment context, and extension contributions. Both use native Pi sections and leave the preamble in place. Sandpiper instead supplies its own templates and uses a patched Pi to keep the dynamic `tools` and `rules` sections with its preamble.

## Sandpiper-only extensions

| Source                         | Purpose                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [`system/`](system/)           | Startup wiring for identity and prompt composition, the Sandpiper header and session environment, and deferred tool discovery |
| [`github/`](github/)           | [GitHub identity integration](../docs/features/github-identity.md)                                                            |
| [`onepassword/`](onepassword/) | [1Password integration](../docs/features/onepassword.md)                                                                      |
| [`chorus.ts`](chorus.ts)       | Parked Chorus room support. Sandpiper does not load it.                                                                       |

For changes to the host wiring or integration tests, see [Pi extension development](../docs/dev/pi-extension-development.md).
