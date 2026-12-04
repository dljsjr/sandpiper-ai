---
name: Pi Extension Development
read_when: Pi extension, extension lifecycle, pi.events, tool registration, custom tools, TUI, extension UI, registerMessageRenderer, registerEntryRenderer, providers, ExtensionAPI, getFlag, SDK, extensions/system
---

# Pi Extension Development

Read this before changing Pi extensions, custom tools, TUI behavior, provider adapters, or SDK integration.

## Key Rules

- Verify against installed Pi docs and source, not stale memory.
- Do not carry provider- or runtime-specific assumptions into Sandpiper behavior. Verify them against the docs first.
- Keep framework-independent logic in package-owned or extension-local modules; keep Pi entrypoints as thin glue.
- Do not use dynamic imports except for optional dependencies.
- Use host-neutral package seams where available before adding Sandpiper-specific logic.
- Store every flag a Sandpiper extension registers with the session so `sandpiper --session <id>` restores it. Flags that apply only to `sandpiper-system-prompt` are exempt. Classify each flag in the [resource adapter test](../../../packages/cli/sandpiper_resources.test.ts).
- For extension UI, start from "Choose an integration point" in Pi's `docs/tui.md`. Prefer `ctx.ui` methods. For rich chat content the model should not see, use `pi.appendEntry()` with `pi.registerEntryRenderer()`. Do not reach into Pi's component tree, such as the chat container behind a widget factory's `tui`; it changes between Pi versions.
- Send user notices through the shared reporter, not `ctx.ui.notify` directly. "Outcomes and messages" in `docs/dev/testing.md` has the rule.
- Built-in extensions and the core modules they import are bundled into `dist/`. After changing them, run `bun run build` and restart Sandpiper; `/reload` does not replace the bundle.
- Do not return `systemPrompt` from `before_agent_start`: on Pi 1.0 it forces that text for one run and is not recorded. Add prompt text through `systemPromptOptions.sections` or Sandpiper's prompt contribution channel. See `.sandpiper/docs/specs/sandpiper-system-prompt.md`.

## Current Extension Surfaces

- `extensions/system/` — Sandpiper identity, system prompt, session continuity, system capabilities
- `extensions/autotoon/` — Pi adapter for AutoTOON and its framework-independent transform in `core.ts`
- `extensions/tattler/` — Tattler peer messaging: `list_peers`, `send_peer_message`, and the inbox
- `extensions/chorus.ts` — Chorus rooms. Parked until a rewrite: the CLI does not load it, and its tests keep it working.
- `extensions/web-fetch/` — `web_fetch` tool
- `extensions/web-search/` — `web_search` tool

## References

- Installed Pi docs: `$PI_CODING_AGENT_PACKAGE/docs/`
- Pi examples: `$PI_CODING_AGENT_PACKAGE/examples/`
- Sandpiper extension overview: `extensions/README.md`
- Sandpiper extension guide: `docs/dev/pi-extension-development.md`
