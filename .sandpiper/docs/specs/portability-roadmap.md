# Sandpiper portability roadmap

Sandpiper is a distinct application that distributes Pi with its own defaults. Pi supplies the command line, terminal UI, agent loop and session machinery. A portable extension works on unmodified Pi without importing Sandpiper or requiring its launcher.

The goal is the smallest maintainable set of Pi changes that preserves the Sandpiper experience. A small patch is preferable to a second implementation of Pi internals. The roadmap excludes a replacement harness on the Pi SDK or Pi Durable, editor integration and a requirement for upstream acceptance.

## What already works

The [five public packages](../../../extensions/README.md#bundled-packages) expose 13 entries. Stock Pi can select individual entries with package filters. Sandpiper pins the packages by commit, bundles their factories and supplies host dependencies at startup. No runtime package installation is necessary.

| Package         | Portable behavior                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| `pi-session`    | Clock, context and model reports, summaries, `skill` and `done`                                        |
| `pi-web`        | Fetch, search and optional page renderers                                                              |
| `pi-background` | Background processes, reminders and monitors. Output buffering no longer requires a patched Pi export. |
| `pi-autotoon`   | Conversion of JSON tool results to TOON                                                                |
| `pi-tattler`    | Peer discovery, messages and inbox delivery                                                            |

`pi-system-notifications` is a shared library, not another Pi extension. It emits `<system_notification>`, recognizes older Sandpiper messages and contributes the protocol once. The migration also covered Navigator, Reinforced Guidance, Fling and Birdup.

The standalone entries expose tools directly. They work without `tool_search` and respect explicit tool restrictions (AGENT-x6av). Sandpiper defers selected tools. A deferred tool has no model-facing declaration until Pi loads it. Pi provides the search engine and remembers loaded tools across session changes.

## Stock Pi 1.10.0 investigations

A run can contain several turns. Each turn includes one model response and any resulting tool calls. The test for portability is what the provider receives on each request, not just what the extension registry reports at startup.

| Trail task | Question                                                                             | Required behavior                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| AGENT-yhzy | Can an extension replace the preamble alone?                                         | Pi keeps the tools and rules current as declarations change. The prompt in session history matches the provider request.   |
| AGENT-zqzn | Can an extension advertise deferred tools throughout a run?                          | Only reachable, unloaded tools appear. After a search, the next request declares the tool and removes its directory entry. |
| AGENT-m5ng | Can an extension identify the tools Pi counts as Model Context Protocol (MCP) tools? | The directory does not repeat tools Pi covers through server discovery or omit unrelated tools with namespaces.            |

These investigations compare unmodified Pi with the [request invariants](sandpiper-system-prompt.md#request-invariants) and [Pi prompt sections](pi-prompt-sections.md). A change to the outgoing request alone does not establish parity with session history, export or the prompt diagnostic.

### Findings and recommendations

Keep the three small patch features for exact Sandpiper behavior on Pi 1.10.0. The public hooks can change what a provider sees, but the tested alternatives disagree with the saved session or prompt inspector. These are recommendations, not new patches.

- AGENT-yhzy: Keep Pi’s `tools` and `rules` rendering with a custom preamble. Stock `customPrompt` drops both sections even though the tool declarations still change. The `context_with_system` hook can replace the preamble on each request, but the saved prompt still contains Pi’s introduction. Combining it with `message_end` restored the effective prompt but saved six system messages instead of four. `ctx.getSystemPrompt()` still returned Pi’s introduction.
- AGENT-zqzn: Keep the directory inside Sandpiper’s patched `tools` section. A section set in `before_agent_start` stayed stale until the next run. For a fixed catalog, `context_with_system` tracked tool declarations and advertised two tools, then one, then none. Only the provider saw this directory. Late registration broke the unchanged request prefix in that prototype. Public APIs suffice to activate `tool_search` when the host permits it.
- AGENT-m5ng: Keep the `isMcpToolName` export while the directory, search activation and warnings share Pi’s classification. Pi checks the `mcp__` prefix and three exact resource names, regardless of origin. An ordinary extension can match. Namespace, registration and source metadata give different answers. Filtering only in the renderer changes activation and warnings.

The isolated probes used local fake models and a local MCP server. The preamble probe covered 48 requests. The directory probe covered 101 requests across 19 cases. The MCP probe covered eight cases. Prefix comparisons measure message stability, not provider cache hits. The Trail tasks record the setups and limits.

Revisit these recommendations if Pi exposes a preamble override that preserves dynamic sections, a section hook before it saves each tool change, or its MCP predicate.

## Possible package boundaries

These are proposals, not new repositories. Each package needs a useful standalone behavior. Sandpiper can supply a small adapter for features that require a patched host.

| Candidate              | Responsibility                                                                                                                              | Boundary to preserve                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `pi-identity`          | Personality templates, interaction style, role, `--identity` text or file overrides and persistence across resume, fork and tree navigation | Identity supplies content through the prompt contribution channel. It does not own product branding or tool discovery.             |
| `pi-system-prompt-ext` | Section order, personalization, prompt contributions, cache stability, diffs, inspection, editing and source mapping                        | `USER.md` and version control detection supply context. Respect user prompts. Keep Pi responsible for tool declarations and rules. |
| `pi-deferred-tools`    | Activate search when appropriate and advertise available tools by name and snippet                                                          | Discovery works independently of personality. Respect host exclusions and do not implement another search engine.                  |

A package split must preserve individual selection on stock Pi and bundled behavior in Sandpiper. The existing five packages do not depend on any of these proposals.

Identity has no known patch dependency. For prompt composition, separate the portable content and diagnostics from the host renderer. For discovery, decide whether a request-only directory for a fixed catalog is useful before creating a standalone package.

## Sandpiper changes under consideration

Only `@earendil-works/pi-coding-agent` differed from the eight upstream Pi packages that we checked. After extraction, the Pi 1.10.0 patch spans 16 files and 35 hunks. The [local patch inventory](../../../docs/dev/build-system.md#local-pi-patch) describes the current implementation. The decisions below describe the target, not changes already in the build.

### Product identity and packaging

| Area                 | Decision or remaining check                                                                                                                                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application identity | Keep the executable, branding, startup header, version, configuration and storage paths, default personality and package selection. Keep the `SANDPIPER_*` aliases for Pi session variables.                                                                                  |
| Package roots        | Keep product metadata separate from Pi assets, templates, docs and examples. Test overriding the metadata source instead of redirecting each asset lookup. Check install detection, changelog and version consumers first.                                                    |
| Network identity     | Use the embedded Pi version for HTTP, provider and MCP identification. Define the distinction between runtime and product versions once.                                                                                                                                      |
| Updates              | Set `PI_SKIP_VERSION_CHECK=1` at startup and remove the update-check patch. Move the comparison against the Pi pin to the maintainer workbench’s `bin/overview`. User-facing updates concern Sandpiper releases.                                                              |
| Google AI Ultra      | Keep Pi’s Google OAuth client disabled pending clarification. Make eligibility independent of package-root resolution before changing that resolution. Ordinary API keys are unaffected.                                                                                      |
| Agent directory      | Keep `PI_CODING_AGENT_DIR` and `SANDPIPER_CODING_AGENT_DIR` consistent after `--agent-dir`. Test whether startup code can synchronize them before factories read configuration. Reassess the `applyAgentDirArg` export after credential changes. Do not duplicate the parser. |

### Credentials

GitHub and 1Password still run inside Sandpiper. The proposed replacements are native forge accounts for agents, version control signing and secret injection once at launch. Live refresh is not a requirement. Tool-result masking must remain independent of the secret source.

Before removing the extensions, test account attribution, signing and credential inheritance. For a launcher such as `op run --environment`, test terminal behavior and make sure that the service account token stays out of child processes.

### Print mode

Keep the reply selection patch. With input, print only the final projected reply from this invocation. A later hidden message must not suppress it. A removed reply or a command that produces no reply must not expose an older answer.

Stock Pi 1.10.0 returned success with empty output after a `pi-session` context report. A resumed command without a model call printed an earlier answer. The first problem also appears in upstream issues [#9379](https://github.com/earendil-works/pi/issues/9379) and [#13270](https://github.com/earendil-works/pi/issues/13270). A `turn_end` report can inform another turn in the same run, even in print mode.

Remove the separate test-only output injection patch. Test identity rejection and background cleanup at their own boundaries. Reserve CLI tests for observable output and exit status. Moving an entire CLI scenario into the test process does not narrow the test.
