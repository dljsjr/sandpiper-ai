# Sandpiper CLI

Sandpiper-branded CLI runtime around [pi-coding-agent](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent). This directory holds source and stable launchers. The root `package.json` owns the `sandpiper-ai-cli` product.

## How It Works

`sandpiper_standalone.ts` connects the runtime to `main(deps)` in `standalone_main.ts`. The main function resolves the product package and sets the Pi environment variables before loading Pi. It then gives Pi the Sandpiper extension factories and returns the exit code.

This path does not install Sandpiper into Pi to load its own behavior.

The bundled `pi-identity` and `pi-tattler` packages store the resolved `--identity` and `--tattler-id` values with the session. A resume restores both without the flags. An explicit `--identity` at process startup replaces the stored override.

Run `sandpiper --version` to print both the Sandpiper and Pi versions.

## Build

```bash
bun run build     # Build both commands and shared chunks under root dist/
bun run pack:cli  # Build, then pack the root product under dist/
```

Run these commands from the repository root with Bun 1.4.4 or later. `pack:cli` uses ordinary `bun pm pack`, not a pack wrapper. Dependency installation does not build runtime bundles.

## Runtime Targets

Use explicit package scripts or paths when testing. The user's `$PATH` may contain another `sandpiper` executable or shell script.

```bash
# Source/dev target
bun run sandpiper-dev -- --help

# Build and run the normal runtime bundle
bun run build
bun run sandpiper-built -- --help

# Stable bin after building
packages/cli/bin/sandpiper --help
```

Both CLI entrypoints use the inline factories in [`sandpiper_resources.ts`](sandpiper_resources.ts). These wire the [bundled Pi packages](../../extensions/README.md#bundled-packages) into Sandpiper's startup and credential integrations. Do not install those packages again in Sandpiper's settings. Resource discovery uses `resources_discover` without a staging step. The built runtime requires no source checkout and creates no metadata sidecar.

Sandpiper ships its system prompt templates, but no built-in skills, Pi prompt templates, or custom themes. Stock themes come from Pi, and user, project, settings-configured, and package resources still load through Pi. `SANDPIPER_STANDALONE_PACKAGE_DIR` selects an existing metadata package and does not generate files.

The stable launchers start on Node.js. To run an installed launcher on Bun, pass its path to `bun`. See the [build workflow](../../docs/dev/build-workflows.md#pack-the-cli) for runtime versions and commands. Journal is an optional standalone package, not a bundled helper.

Package-management commands such as `install`, `list`, `remove`, and `update` operate on the normal Sandpiper global/project settings files.

## System prompt diagnostic

`sandpiper-system-prompt` loads extensions, tools, skills, context files, and appended prompt sources. It uses the same `pi-identity` resolver and `pi-system-prompt-ext` rendering hooks as the main CLI. Sandpiper captures the first request's prompt in-process and prints it to stdout without contacting a model provider.

Run it from source:

```bash
bun run system-prompt-dev -- --approve > /tmp/system-prompt.txt
```

After building the root product, use the stable bin:

```bash
packages/cli/bin/sandpiper-system-prompt --approve > /tmp/system-prompt.txt
```

It accepts prompt-affecting Sandpiper/Pi flags such as `--identity`, `--append-system-prompt`, `--tools`, and resource discovery flags. It uses an in-memory session, so its `--identity` value does not change any saved session. It rejects positional prompt messages and `@file` arguments. Diagnostics go to stderr.

Pass `--json` for machine-readable output containing the rendered prompt and the resolved paths of file-backed identity, system prompt, appended prompt, and context inputs. Raw prompt flag values are intentionally absent from the source list because they have no file to update.

The JSON output also has `editableSpans`. A span gives the position of text in the prompt and in its source file. See [editable spans](../../.sandpiper/docs/specs/sandpiper-system-prompt.md#editable-spans).

Pass `--blocks` to print each Sandpiper template block under its key, then the full prompt. Pi-generated sections and extension contributions appear only in the full prompt. If you pass both `--json` and `--blocks`, the command prints JSON.

Pass `--edit` to open the rendered prompt in a Glimpse editor window instead. File-backed text is editable there; edits are previewed as diffs before they are written to their files. See "Prompt editor" in the [system prompt spec](../../.sandpiper/docs/specs/sandpiper-system-prompt.md#prompt-editor) for the editor flags.

The bin also satisfies `birdup`'s runner contract:

```bash
birdup roux --runner "$PWD/packages/cli/bin/sandpiper-system-prompt" > /tmp/roux-system-prompt.txt
```

## Key Files

| File                          | Purpose                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `sandpiper_standalone.ts`     | Runtime shim that passes real dependencies to `main(deps)`                                                              |
| `standalone_main.ts`          | Configures the Sandpiper runtime and starts Pi                                                                          |
| `sandpiper_system_prompt.ts`  | Diagnostic shim that passes real dependencies to `main(deps)`                                                           |
| `system_prompt_main.ts`       | Configures the diagnostic and selects the output format                                                                 |
| `system_prompt_diagnostic.ts` | SDK-based diagnostic session orchestration                                                                              |
| `prompt_editor/`              | `sandpiper-system-prompt --edit`: maps the rendered prompt to its files, and serves the editor page in a Glimpse window |
| `bin/sandpiper`               | Stable workspace bin shim for the normal runtime                                                                        |
| `bin/sandpiper-system-prompt` | Stable workspace bin shim for the system prompt diagnostic                                                              |
| `deferred_pi_import.ts`       | Load-order shim so Sandpiper imports Pi only after package metadata env vars are set                                    |

## Pi asset resolution

Sandpiper sets two separate package paths before importing Pi. `PI_PACKAGE_DIR` points to the root product package for branding, version, documentation, and `.sandpiper` configuration. `PI_CODING_AGENT_PACKAGE` points to the installed Pi dependency for themes, UI assets, HTML export templates, and Pi's documentation and examples. A local Bun patch separates these paths.

The published tarball includes the patched Pi dependency through `bundledDependencies`. Consumers do not need to apply patches or run installation scripts.
