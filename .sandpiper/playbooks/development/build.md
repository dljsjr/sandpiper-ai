---
name: Build System
read_when: modifying build scripts, root product package.json, root dist output, bin launchers, bun pm pack, deciding whether a change needs a build step
---

# Build System

Read this before you change build scripts, package metadata, or generated output.

## Key rules

- Edit source, not generated files under root `dist/`.
- Use the pinned Bun 1.4.4 toolchain. The installed CLI defaults to Node. See [the runtime requirements](../../../docs/dev/build-system.md#cli-tarball).
- `bun install` installs dependencies only. It must not build Sandpiper.
- Run `bun run build` for both JavaScript entrypoints and shared chunks under root `dist/`.
- Run `bun run pack:cli` from the root to build and pack. It uses ordinary `bun pm pack --ignore-scripts --destination ./dist`, not a pack wrapper.
- Keep the product identity `sandpiper-ai-cli` and existing `packages/cli/bin/` launcher paths.
- Pack root documentation and the license directly. Do not add staging, temporary package directories, or metadata sidecars.
- The product ships no built-in skills, Pi prompt templates, or custom themes. Pi loads user, project, settings-configured, and package resources. Do not add a product-owned resource location.
- `packages/core/system-prompt/` holds Sandpiper's system prompt templates. They are not Pi prompt templates. The root file list packs them directly. Core loads them at run time in both layouts and passes them to `pi-system-prompt-ext` for rendering.
- The CLI bundles the extension factories in `packages/cli/sandpiper_resources.ts`. Pi loads additional user and project extensions from source TypeScript. Do not add a separate extension build step.
- Core and extension-local modules use source TypeScript. Do not restore separate JavaScript or declaration emission.
- Keep one root manifest and lockfile. Pin registry dependencies to exact versions. Pin bundled packages and libraries by public `git+https` URL with the full Git commit hash. Use relative imports for internal source modules.
- Run `bun check` after package metadata changes, including Knip's unused dependency check.
- Sandpiper patches `@earendil-works/pi-coding-agent` locally through `patches/` and `patchedDependencies`. Redo the patch after each Pi version change. Follow "Local Pi patch" in `docs/dev/build-system.md`.

## Build commands

| Need                                               | Command                                             |
| -------------------------------------------------- | --------------------------------------------------- |
| Both commands and shared chunks                    | `bun run build`                                     |
| Build and pack the root product without publishing | `bun run pack:cli`                                  |
| Pack existing output without rebuilding            | `bun pm pack --ignore-scripts --destination ./dist` |

The build replaces only root `dist/`. Packing writes `dist/sandpiper-ai-cli-0.0.1.tgz`, with the filename set by the product version. There is no Turbo cache, recursive dependency cleaner, resource staging helper, or custom pack wrapper.

## Source paths

- Root `package.json` owns product metadata, bins, file selection, dependencies, and build/test commands.
- `packages/cli/` contains both source entrypoints and the stable `bin/` launchers.
- `packages/core/src/` contains shared modules imported directly by relative path. It has no separate package manifest.
- `pi-background` supplies the worker source at `node_modules/pi-background/src/monitor-worker.js`. The CLI build puts the worker in `dist/` alongside the bundled runtime.
- `devtools/` holds the lint gate plugins (`lint/`), the end-to-end tests with their isolated environment helper and mock provider (`e2e/`), build and pack regressions, and the jj test fixture.

## Verification

Run focused tests while you work. Before completion, run:

```sh
bun check
bun run test
```

Run the built commands directly when their behavior changed:

```sh
packages/cli/bin/sandpiper --help
packages/cli/bin/sandpiper-system-prompt --help
```
