# How to work on Pi extensions in Sandpiper

Sandpiper builds on Pi's extension system. When you change extension behavior in this repository, first decide which surface owns the behavior.

## Choose the extension surface

| Surface                                                                          | Use for                                                                                                               |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`extensions/system/`](../../extensions/system/)                                 | Startup wiring, header, session environment, and deferred tool discovery                                              |
| `extensions/github/` and `extensions/onepassword/`                               | Sandpiper's credential and identity integrations                                                                      |
| [Standalone extension repositories](../../extensions/README.md#bundled-packages) | Session tools, web, background processes and monitors, AutoTOON, Tattler, `--identity`, and system prompt composition |
| `packages/cli/sandpiper_resources.ts`                                            | Sandpiper factory registration and host-specific options                                                              |

Keep entrypoints thin. Put reusable logic in package-owned modules or extension-local framework-independent modules, then wire that logic to Pi APIs at the edge.

## Check the Pi docs

Pi's API is the source of truth for extension lifecycle, tools, TUI components, providers, skills, themes, packages, SDK usage, and prompt templates.

When working in this repository, use the installed Pi package docs:

```bash
ls "$PI_CODING_AGENT_PACKAGE/docs"
```

Useful starting points:

- `$PI_CODING_AGENT_PACKAGE/docs/extensions.md`
- `$PI_CODING_AGENT_PACKAGE/docs/tui.md`
- `$PI_CODING_AGENT_PACKAGE/docs/sdk.md`
- `$PI_CODING_AGENT_PACKAGE/docs/packages.md`
- `$PI_CODING_AGENT_PACKAGE/examples/`

Provider, model, and sampling behavior lives in a different package. For anything about
providers, model capabilities, tool sampling (strict JSON schema, grammar tools), or
streaming, read pi-ai's README first:

```bash
less node_modules/@earendil-works/pi-ai/README.md
```

Read these docs before deriving behavior from compiled `dist/` sources. Reading the shipped
JavaScript tells you what the code does; it does not tell you what the API promises, and the
two have differed in ways that changed our conclusions.

When adopting a capability announced in Pi's `CHANGELOG.md`, follow the doc links in that
entry before writing the adoption plan. Entries link directly to the header describing the
feature's contract — `../ai/README.md#...` for provider and sampling behavior, `docs/...`
for coding-agent surfaces. We once adopted a tool-sampling flag from its changelog summary
alone, misread what it guaranteed, shipped it, and reverted it; the entry we planned from
linked to the answer twice.

For upstream source browsing, see the [Pi coding-agent package](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent).

## React to lifecycle events, not idle checks

When extension code needs to act at a point in Pi's run, such as a turn boundary, the end of a run, or the end of a compaction, subscribe to the lifecycle event for that point: `turn_end`, `agent_settled`, `session_compact`, and the others listed in Pi's `extensions.md`. If the code needs to know whether a run is active, keep a flag from `agent_start` and `agent_settled`.

Do not poll `ctx.isIdle()` on a timer or use it to infer run state from inside event handlers. Once a run starts, it stays false until `agent_settled`, so inside a run it is a constant. `ctx.isIdle()` and `ctx.waitForIdle()` are for code that has no lifecycle hook, such as a slash command handler that must wait for the agent before changing the session.

## Work from source

To change a bundled package, work in its own repository, then update Sandpiper's dependency pin and run `bun install`. To change how Sandpiper uses a package, start in [`packages/cli/sandpiper_resources.ts`](../../packages/cli/sandpiper_resources.ts). Run `bun run build` after changing either the pin or the Sandpiper wiring. Sandpiper bundles the factories. Pi loads additional file-backed extensions through jiti.

For identity and prompts, [`startup-hooks.ts`](../../extensions/system/startup-hooks.ts) connects the typed `pi-identity` resolver to `pi-system-prompt-ext`. Edit the [Sandpiper Markdown templates](../../packages/core/system-prompt/) in this repository to change the product's prompt prose. Use [prompt contributions](prompt-contributions.md) or native Pi sections to add extension-owned text.

Use package tests for the package's behavior. Use Sandpiper integration tests for factory options, prompt and lifecycle behavior, and CLI interactions. See [Build system](build-system.md) for the build flow.

## Verify behavior

Use focused tests while working:

```bash
bun run test:vitest -- <testpath>
```

Before completion, run:

```bash
bun check
bun run test
```
