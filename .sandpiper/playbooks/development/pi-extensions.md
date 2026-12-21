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
- In Sandpiper-owned code, send user notices through the shared reporter, not `ctx.ui.notify` directly. "Outcomes and messages" in `docs/dev/testing.md` has the rule.
- Built-in extensions and the core modules they import are bundled into `dist/`. After changing them, run `bun run build` and restart Sandpiper; `/reload` does not replace the bundle.
- Do not return `systemPrompt` from `before_agent_start`. Pi forces that text for one run and does not record it. Use `systemPromptOptions.sections` or the [`pi-system-prompt-ext` contribution channel](../../../docs/dev/prompt-contributions.md).

## Current Extension Surfaces

- `extensions/system/` owns the startup adapter, header, session environment, and deferred tool discovery. The adapter wires `pi-identity` into `pi-system-prompt-ext`. GitHub and 1Password stay inline in `extensions/github/` and `extensions/onepassword/`. Sandpiper owns its [prompt templates](../../docs/specs/sandpiper-system-prompt.md#templates).
- `packages/cli/sandpiper_resources.ts` imports and configures the [bundled package factories](../../../extensions/README.md#bundled-packages). For their implementation and unit tests, work in the package repositories. Do not also load their standalone entrypoints in Sandpiper.
- `extensions/chorus.ts` is parked. The CLI does not load it.

## References

- Installed Pi docs: `$PI_CODING_AGENT_PACKAGE/docs/`
- Pi examples: `$PI_CODING_AGENT_PACKAGE/examples/`
- Sandpiper extension overview: `extensions/README.md`
- Sandpiper extension guide: `docs/dev/pi-extension-development.md`
