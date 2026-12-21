# Cross-extension prompt contributions

- **Diátaxis mode**: Explanation
- **Applies to**: Extension authors contributing content to the system prompt
- **Contract owner**: [pi-system-prompt-ext](https://git.dougstephen.dev/sandpiper/pi-system-prompt-ext)

## The problem

In Sandpiper, `pi-system-prompt-ext` sets `systemPromptOptions.customPrompt` in `before_agent_start`. This replaces Pi's default preamble. Returning `systemPrompt` also forces text for one run instead of recording it in the transcript. Use the contribution channel below to add text to the Sandpiper preamble, or set `systemPromptOptions.sections` to add a separate Pi section.

This is the bug that broke the YAAMS memory bootstrap: `pi-yaams` appended a `<memory>` block to the system prompt, then Sandpiper's startup hook rebuilt the prompt from scratch and lost the block.

The root cause is compositional: the `before_agent_start` event chains system prompt mutations across handlers, but a handler that _replaces_ the prompt (instead of appending to it) breaks the chain for any earlier handler.

## Why not just fix the ordering?

Extension load order in Pi is deterministic but not easily controllable:

1. **Project-local** extensions (`.sandpiper/extensions/`)
2. **Global** extensions (`agentDir/extensions/`)
3. **Configured package** extensions (from `settings.json`)
4. **Inline extension factories** (including the Sandpiper system adapter and bundled tools)

Configured packages load before inline factories, so `pi-yaams` (a package) runs before Sandpiper's startup hook (inline). Reordering these is possible but brittle — it couples correctness to an implicit ordering contract that extension authors may not know about.

## The lifecycle-based coordination pattern

Instead of relying on load order, use Pi's guaranteed lifecycle sequence:

```
all extension factories load/await
  │
  ├─► session_start
  ├─► resources_discover
  │
  ▼
per turn:
  ├─► before_agent_start
```

The invariant: by the time `session_start` fires, every extension has registered its lifecycle handlers. By the time `resources_discover` fires, every `session_start` handler has completed.

This means:

1. **Before `resources_discover`**: `pi-system-prompt-ext` subscribes to the `sandpiper:prompt-contribution` event bus channel for the session.

2. **`resources_discover`**: Other extensions emit their prompt contribution registrations on that channel. The listener is already present.

3. **`before_agent_start`**: The package resolves contributed text once, then reuses it on later turns. In Sandpiper, `prepend` contributions go before the product preamble and default or `append` contributions go after it. A user-provided custom prompt bypasses Sandpiper's preamble assembly.

## Contribution contract

The `pi-system-prompt-ext/prompt-contributions` module owns the contract. The event channel remains `sandpiper:prompt-contribution`:

```typescript
export const SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL =
  "sandpiper:prompt-contribution";

export interface SandpiperPromptContribution {
  readonly id: string;
  readonly phase?: "prepend" | "append";
  readonly acknowledge?: () => void;
  readonly getContent: () => string | Promise<string | undefined> | undefined;
}
```

### Contract rules

1. **Contributors must emit during `resources_discover`** (or later, before the first `before_agent_start`). Emitters during factory/init are not guaranteed to find a listener.

2. **Event bus handlers must be synchronous** — `pi.events.emit()` does not await async handlers. Do registration/enqueue only in the handler; defer async work to `getContent()`.

3. **Each contributor provides an `id`** for deduplication. `resources_discover` can fire on reload; the collector deduplicates by trimmed `id`, first wins.

4. **`phase` controls position in the assembled prompt**: `'prepend'` blocks are placed before the Sandpiper prompt; default/`'append'` blocks are placed after it. This is a position directive, not a category label.

5. **`getContent()` must supply text that the collector can reuse.** The collector calls it on the first assembly, then reuses the result for the session.

6. **Contributors do not modify `event.systemPrompt`** — the prompt builder owns the final assembly. Contributors provide content; the builder decides placement.

7. **`acknowledge()` tells the contributor that the collector accepted the registration.** The collector calls it synchronously for the first valid registration of an `id`, not for duplicates. If no collector acknowledges the contribution, an extension can add a native section in `before_agent_start` instead.

### Example: contributing extension

```typescript
const SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL = "sandpiper:prompt-contribution";

pi.on("resources_discover", async (_event, _ctx) => {
  pi.events.emit(SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL, {
    id: "my-extension-prompt-block",
    phase: "append",
    getContent: async () => buildPromptBlock(),
  });
});
```

## Built-in credential sections

The GitHub and 1Password extensions stay in Sandpiper. Sandpiper supplies their typed credential state to `pi-system-prompt-ext` through the startup adapter, not through the text contribution channel. The first `before_agent_start` waits for GitHub activation and snapshots the active bot name and whether 1Password loaded its Environment. This also works when a file-backed extension starts a turn before the bundled `session_start` handlers run.

The prompt builder renders the shipped credential templates from that snapshot for the life of the runtime. The GitHub extension uses [pi-system-notifications](https://git.dougstephen.dev/sandpiper/pi-system-notifications) to send a hidden notice if the active identity differs from the latest notice on the selected branch or, if there is no notice, from the preamble snapshot. Sandpiper supplies the prompt instructions for these notices. The GitHub extension checks after expiry, at runtime startup, after branch navigation or compaction, and before every model turn. The turn-boundary check covers turns that another extension starts before the navigation or compaction handlers finish. It does not change the preamble.

## Event bus constraints

The event bus (`pi.events`) is a thin wrapper over Node's `EventEmitter`. It is **not durable** — messages emitted with no listener are dropped silently. Emit during `resources_discover`, when the collector is ready regardless of extension load order.

The protocol is synchronous registration, deferred content resolution: the handler enqueues the contribution object synchronously; async content generation happens later via `getContent()` during prompt assembly.

## Alternative: preserve tags

A simpler but less principled alternative: extensions wrap their prompt contributions in a known XML tag before appending to `event.systemPrompt`, and the Sandpiper startup hook parses those tags out of the incoming prompt before rebuilding, then re-appends them afterward.

```xml
<sandpiper-preserve source="pi-yaams" id="memory-bootstrap">
  ...extension-owned prompt block...
</sandpiper-preserve>
```

This works with the current `before_agent_start` chain without changing the protocol, but it relies on string parsing of the prompt — something the Sandpiper system prompt architecture explicitly avoids. It's a reasonable bridge but not the long-term API.

## Why not a Pi API for prompt contributions?

A first-class `pi.registerPromptBlock()` API would be the cleanest solution:

- Extensions register blocks during init
- The prompt builder collects them at assembly time
- No event bus protocol needed
- No load-order dependence

This would require a change to Pi's extension API. The lifecycle-based coordination pattern described here works with the current API and can be replaced by a proper Pi API when one becomes available.

## Prefix-cache stability

A provider can reuse a cached request prefix when its contents stay the same. The collector resolves contribution text once and reuses it on later turns so contributions do not change that prefix. If content must change within the session, use a native Pi section and account for possible cache misses.

## Stock Pi

In stock Pi, `pi-system-prompt-ext` adds its profile, environment, and contributions through a native Pi section. It does not replace Pi's preamble or reproduce Sandpiper's patched prompt layout. If the collector is absent, use the fallback in [Contribution contract](#contribution-contract).

## Verifying prompt contributions in live agents

If a contribution block is correctly assembled in `before_agent_start`, it is visible in the agent's context. An agent that cannot see a contribution block does not have it — do not rationalize missing blocks as self-introspection unreliability.

For verification, use:

- `YAAMS_BOOTSTRAP_DEBUG_FILE` — pi-yaams writes the computed block (or skip reason) to this file
- `sandpiper-system-prompt` prints the full prompt, with contributions, without a provider request. Pass `--blocks` to print each Sandpiper template block before the full prompt. Pi's `model` section names the model that `--model` selects, or the default model in settings. Look in the full prompt for extension contributions and Pi-generated sections.
- A `before_provider_request` hook that captures the actual provider payload — this is the strongest proof, since it shows the exact bytes sent to the model

## Turns started by extensions

Since Pi 1.2.0, a run started by `pi.sendMessage(..., { triggerTurn: true })` while the agent is idle, as Tattler and background-process wakes do, emits `before_agent_start` with `messageType: "custom"`. Sandpiper's prompt, contributions included, reaches those turns the same way it reaches prompted runs, including a fresh session whose first run is such a turn. Earlier Pi versions skipped the hook for these runs (upstream [pi#5581](https://github.com/earendil-works/pi/issues/5581)). See the [Sandpiper system prompt architecture](../../.sandpiper/docs/specs/sandpiper-system-prompt.md).

## See also

- [Pi extension development](pi-extension-development.md) — Sandpiper extension surfaces and Pi API reference
- [Sandpiper system prompt architecture](../../.sandpiper/docs/specs/sandpiper-system-prompt.md) — current prompt construction internals
- Pi docs: `$PI_CODING_AGENT_PACKAGE/docs/extensions.md` — lifecycle event order and handler contracts
