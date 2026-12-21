# Build system reference

The root `package.json` owns the `sandpiper-ai-cli` product. Sandpiper runs from either the checkout or a packed installation. Both layouts use root `dist/`.

Use this page to understand the build structure. For commands, see [How to build and verify Sandpiper changes](build-workflows.md).

## Pipeline

`bun install` only installs dependencies and applies the local Pi patch. It does not build Sandpiper.

`bun run build` removes root `dist/`, then runs one Bun build with `--target=bun` for both entrypoints. It produces JavaScript bundles and shared chunks. Both Node.js and Bun run those bundles through the launchers. The build does not produce a compiled executable.

Bundling is a size choice, not a requirement. Running the source TypeScript directly also worked when the build was simplified, but the prototype tarball grew from about 39.8 MB to 52.9 MB, because complete dependency packages replaced the bundled code.

## Product layout

| Path                                               | Purpose                                                                          |
| -------------------------------------------------- | -------------------------------------------------------------------------------- |
| `package.json`                                     | Product identity, version, runtime dependencies, file list, and both bin entries |
| `dist/`                                            | Built runtime, system prompt diagnostic, and shared chunks                       |
| `packages/cli/bin/`                                | Stable launchers that load the bundles in root `dist/`                           |
| `packages/cli/sandpiper_*.ts`                      | Bundle entry shims that pass the real dependencies to each `main(deps)`          |
| `packages/core/system-prompt/`                     | System prompt templates, read at run time                                        |
| `docs/`, `README.md`, `CONTRIBUTING.md`, `LICENSE` | Root-owned documentation and license, packed directly                            |

The CLI bundles built-in extensions through the factory wiring in [`packages/cli/sandpiper_resources.ts`](../../packages/cli/sandpiper_resources.ts). Pi loads additional user and project extensions from TypeScript through jiti. Core and extension modules need no separate JavaScript or declaration build.

The source shims also run directly in development. Each main function sets the Pi environment before the shim loads Pi. They read product metadata from the same package in either layout. A local Pi patch resolves Pi assets from the coding-agent dependency instead. Startup does not write into the installation.

The build has no Turbo graph, cache restoration, resource staging, or documentation copying. Output cleanup affects root `dist/`, not dependency directories.

## Build tools and developer tools

The repository pins Bun 1.4.4 to build and pack the product. Earlier packing behavior is not supported. TypeScript, Vitest, Biome, and Knip support development checks.

The mise tools mcporter, jscpd, hike, and lizard are developer conveniences, not build steps. Web search uses Pi's standalone MCP client instead of the mcporter application library. This does not remove the separate developer CLI.

## Dependency resolution

With one root manifest and no workspaces, Bun installs every dependency into the root `node_modules/` directory. Extension dependencies resolve from there.

One root `package.json` and `bun.lock` own all dependencies. Use exact registry versions and relative imports for internal source modules. The seven [bundled Pi packages](../../extensions/README.md#bundled-packages), including `pi-identity` and `pi-system-prompt-ext`, are `devDependencies`. The shared `pi-system-notifications` library is also a `devDependency`, but is not a Pi package. Each uses a public `git+https` URL and the full commit hash, in the form `git+https://git.dougstephen.dev/git/sandpiper/NAME#<full-commit-hash>`. The build bundles their imported code. Sandpiper does not install them as Pi packages at run time.

The `@earendil-works/pi-*` packages, jsdom, and the 1Password SDK remain runtime dependencies. A second `bun build` produces `dist/monitor-worker.js` from `node_modules/pi-background/src/monitor-worker.js`. The worker loads `quickjs.wasm` from `quickjs-wasi`, which the CLI packs through `bundledDependencies`. The 1Password SDK loads its WebAssembly file from `@1password/sdk-core` at run time.

`bun check` runs TypeScript, Biome, and Knip. Knip analyzes both CLI entrypoints in one root workspace. Its production-only dependency ignores cover the external runtime packages. Test extensions loaded by file path are explicit non-production entrypoints.

One root `vitest.config.ts` defines the test projects. See [Testing](testing.md) for the four lanes.

## Local Pi patch

Sandpiper carries a local patch of `@earendil-works/pi-coding-agent` in `patches/@earendil-works%2Fpi-coding-agent@1.10.0.patch`. `bun install` applies it through `patchedDependencies` in the root `package.json`.

The patch changes thirteen JavaScript modules and three TypeScript declaration files:

- `dist/cli/agent-dir-arg.js` keeps `PI_CODING_AGENT_DIR` equal to `SANDPIPER_CODING_AGENT_DIR` when `--agent-dir` sets the profile.
- `dist/core/model-runtime.js` registers the Google AI Ultra provider only for stock Pi. Google approves its OAuth client for Pi alone. Sandpiper does not offer that sign-in.
- `dist/core/system-prompt.js` links the default prompt to Pi's README, docs, and examples. It preserves the tools and rules sections when `customPrompt` is set, whether by the user or by Sandpiper's prompt hook. It also adds a `deferredTools` option. When `tool_search` is declared, the tools section lists the deferred tools that are not loaded yet in a `<deferred_tools>` block. `dist/core/system-prompt.d.ts` declares the option.
- `dist/index.js` exports `isMcpToolName` for Sandpiper's deferred tool prompt hook, which excludes tools covered by Pi's MCP prompt sections. It also exports `applyAgentDirArg`, which selects the agent profile before Sandpiper loads 1Password settings. `dist/index.d.ts` declares both exports. `pi-background` uses its own buffer, so the patch does not export Pi's `OutputAccumulator`.
- `dist/config.js` resolves themes, UI assets, HTML export templates, and Pi's docs and examples from `PI_CODING_AGENT_PACKAGE`. Product metadata and Sandpiper's docs still come from `PI_PACKAGE_DIR`.
- `dist/extensions/codemode/tool.js` and `dist/core/auth-guidance.js` link to the codemode, providers, and models guides in the Pi package.
- `dist/modes/interactive/interactive-mode.js` links its sign-in dialog to Pi's providers guide. It gives Pi's update check the Pi version from `PI_CODING_AGENT_VERSION` instead of the product version from `PI_PACKAGE_DIR`.
- `dist/modes/print-mode.js` prints the final content of the current invocation's reply when given input. If the input produces no reply or a context edit removes it, it prints nothing instead of echoing an earlier reply. It also takes an optional output port so in-process tests can capture replies and errors. `dist/modes/print-mode.d.ts` declares the port, and `dist/modes/diagnostics-stderr.js` sends diagnostics through it. Without a port, Pi still writes to stdout and stderr.
- `dist/utils/pi-user-agent.js`, `dist/core/client-identity.js`, and `dist/extensions/mcp/runtime.js` identify Pi by the Pi version from `PI_CODING_AGENT_VERSION`. This covers the `User-Agent` of requests to pi.dev, GitHub, and model providers, and the client information sent to MCP servers. Unpatched, they send the product version.

The patch applies during dependency installation. The packed CLI includes the patched dependency through `bundledDependencies`. Consumer installations do not inherit root patch declarations.

The patch is tied to an exact Pi version. Redo it after each Pi upgrade:

1. Update the version pins. Run `bun patch @earendil-works/pi-coding-agent`. Bun warns that the old patch no longer applies. That is expected.
2. Reapply the changes marked `Sandpiper local patch` in `node_modules/@earendil-works/pi-coding-agent`. Edit the files, or run `patch -p1 --no-backup-if-mismatch` in that directory with the old patch file as input. Without that option, `patch` leaves a `.orig` backup beside each file whose hunks moved, and Bun records the backups in the new patch.
3. Compare each reapplied block with the Pi code around it. A block that copies Pi's text does not follow a change in Pi.
4. Run `find node_modules/@earendil-works/pi-coding-agent -name '*.orig' -o -name '*.rej'`. It must print nothing.
5. Run `bun patch --commit 'node_modules/@earendil-works/pi-coding-agent'`. Delete any `.bun-tag-*` entries from the new patch. Remove the old patch file and its `patchedDependencies` entry in `package.json` if Bun leaves them. Run `grep '^diff' patches/*.patch`. It must list only the files named above.
6. Run `bun run test:vitest -- devtools/testing/session-harness.test.ts extensions/system/prompt-ownership.contract.test.ts extensions/system/deferred-tools-prompt.test.ts extensions/system/background-process-tools.test.ts packages/cli/pi_asset_paths.contract.test.ts packages/cli/system_prompt_diagnostic.test.ts devtools/e2e/identity-resume.e2e.test.ts`, then run the full checks.
7. Compare `PI_SUBCOMMANDS` in `packages/cli/standalone_main.ts` with the commands that Pi's `main.js` dispatches before it parses flags. Pi exports no list, so a new Pi subcommand would otherwise lose `--version` to Sandpiper's version output.

## CLI tarball

Run `bun run pack:cli` from the repository root. It builds, then runs ordinary `bun pm pack --ignore-scripts --destination ./dist`. The tarball is `dist/sandpiper-ai-cli-0.0.1.tgz`, with its filename set by the product version.

Direct packing uses the root file list and includes the dependencies named in `bundledDependencies`. The file list selects `dist/**/*.js` and `dist/**/*.js.map`, not arbitrary output or previous tarballs. Packing does not build the application. There is no temporary package directory or pack wrapper.

The installed package includes both launchers, root output, the system prompt templates, public docs, the license, and patched runtime dependencies. It ships no built-in skills, Pi prompt templates, or custom themes. Stock themes come from Pi. Configured custom resources remain supported through the SDK.

The installed launchers start Node.js (24.15.0 or later in the 24.x line, or 26 or later). No source checkout or installation scripts are needed. To use Bun 1.4.4 or later instead, invoke the installed launcher with `bun <path-to-launcher>`. For example, after a local npm install:

```sh
bun ./node_modules/.bin/sandpiper --version
bun ./node_modules/.bin/sandpiper-system-prompt --help
```

`devtools/packedCli.e2e.test.ts` installs the tarball offline with an empty npm cache and disabled scripts. It runs both commands under Node.js and Bun from a read-only installation outside the checkout.

## Verification

Use `bun check` for type checks, formatting, lint, and unused code/dependency checks. Use `bun run test` for the full Vitest suite.

When command output changes, build first and smoke-test the workspace bins:

```sh
bun run build
packages/cli/bin/sandpiper --help
packages/cli/bin/sandpiper-system-prompt --help
```

## Related docs

- [How to build and verify Sandpiper changes](build-workflows.md)
- [Pi extension development](pi-extension-development.md)
- [Contributing guide](../../CONTRIBUTING.md)
