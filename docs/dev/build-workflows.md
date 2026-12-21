# How to build and verify Sandpiper changes

Use this guide to select the build and verification commands for a change. Use Bun 1.4.4, the pinned toolchain version. For the pipeline and output layout, see [Build system reference](build-system.md).

## Choose the command

| You changed                                  | Build command                                                       |
| -------------------------------------------- | ------------------------------------------------------------------- |
| CLI, built-in extension, or core source      | `bun run build`                                                     |
| Root build scripts or product metadata       | `bun run build`                                                     |
| Bundled Pi package pin                       | `bun install`, then `bun run build`                                 |
| Sandpiper system prompt Markdown             | No build required. Start a new session to read the templates again. |
| Public documentation or license              | No build required. Pack again to refresh the tarball.               |
| Configured custom skills, prompts, or themes | No application build. Update the separately managed resource.       |

## Run tests while developing

Run the smallest relevant Vitest suite first, or the whole unit lane:

```sh
bun run test:vitest -- <testpath>
bun run test:unit
```

[Testing](testing.md) describes the test lanes and what each one can touch.

Run both repository gates before completion:

```sh
bun check
bun run test
```

Do not use bare `bun test` as the repository gate. It invokes Bun's test runner instead of the configured Vitest suite.

## Build all local output

```sh
bun run build
```

The command replaces root `dist/` with both JavaScript entrypoints and their shared chunks. The build also places the monitor worker from `pi-background` in `dist/`. No core emission or resource staging step runs.

## Pack the CLI

Run from the repository root:

```sh
bun run pack:cli
```

The command builds, then packs the root product into `dist/sandpiper-ai-cli-0.0.1.tgz`. The filename follows the root product version.

To pack existing output without rebuilding, run the underlying Bun command from the root:

```sh
bun pm pack --ignore-scripts --destination ./dist
```

This direct packing command does not build the runtime.

The tarball includes root output, stable launchers, Sandpiper's system prompt templates, public documentation, the license, and patched runtime dependencies. It omits built-in skills, Pi prompt templates, and custom themes. No staging directory or pack wrapper is needed.

Use npm to install the tarball without installation scripts. The installed commands start on Node.js 24.15.0 or later in the 24.x line, or Node.js 26 or later:

```sh
npm install --global --ignore-scripts ./dist/sandpiper-ai-cli-0.0.1.tgz
```

Make sure that the package works outside the checkout:

```sh
bun run test:vitest -- devtools/packedCli.e2e.test.ts
```

This test installs offline with an empty npm cache and disabled scripts. It runs both commands under Node.js and Bun from a read-only installation.

### Run the installed commands on Bun

With Bun 1.4.4 or later, pass the path to the launcher to Bun. For a global npm install:

```sh
bun "$(command -v sandpiper)" --version
bun "$(command -v sandpiper-system-prompt)" --help
```

For a local npm install, use `./node_modules/.bin/sandpiper` or `./node_modules/.bin/sandpiper-system-prompt` as the launcher path.

## Smoke-test built commands

```sh
packages/cli/bin/sandpiper --version
packages/cli/bin/sandpiper-system-prompt --help
```

These launchers start on Node.js. They use the same layout in the checkout and in the installed product. `--version` prints both Sandpiper's version and Pi's version.

If you need to test startup without your own configuration, run the commands from a temporary project. Set `HOME`, `SANDPIPER_CODING_AGENT_DIR`, and `XDG_RUNTIME_DIR` to separate directories under that project. Run `sandpiper-system-prompt --json` to test machine-readable output or `--blocks` to test the labeled prompt blocks.

## Repair common problems

### Sandpiper has not been built

Run:

```sh
bun run build
```

The bin shims require root `dist/` output. Dependency installation does not create it.

### Custom resources use old behavior

Update the configured resource files or their separately installed package. Pi loads user, project, settings-configured, and package resources at runtime. Standalone packages such as Journal are installed and updated separately.

### A dependency cannot be resolved

Install dependencies from the repository root:

```sh
bun install
```

Extensions resolve dependencies from the hoisted root `node_modules/` directory.
