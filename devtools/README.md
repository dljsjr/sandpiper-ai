# Devtools

Test support, lint gate rules, end-to-end tests, and build regressions for this workspace. [Testing](../docs/dev/testing.md) describes the test lanes.

| Path                                 | Contents                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| [`lint/`](./lint/)                   | GritQL plugins of the lint gate, and the test that proves the gate rules fire |
| [`e2e/`](./e2e/)                     | End-to-end tests that start Sandpiper processes, and their harness            |
| [`pty/`](./pty/)                     | Terminal screen tests that start the built CLI in a pseudo-terminal           |
| [`testing/`](./testing/)             | In-process Pi sessions, scripted models, and fakes for host APIs              |
| [`test-fixtures/`](./test-fixtures/) | The jj configuration fixture for isolated tests                               |

## Build and package tests

The root product builds both entrypoints into root `dist/` with `bun run build`. Run `bun run pack:cli` from the repository root to build and pack. It uses ordinary `bun pm pack --ignore-scripts --destination ./dist`. The package includes root documentation, the license, and patched runtime dependencies directly.

The former production helpers `clean.ts`, `packCli.ts`, and `stageCliResources.ts` are retired. There is no recursive dependency cleaner, temporary pack directory, or resource staging step. Their removal does not remove the runtime test infrastructure.

`packedCli.e2e.test.ts` covers offline installation with scripts disabled and both commands on Node.js and Bun in a read-only installation outside the checkout. `rootProductMetadata.contract.test.ts` covers the package metadata, replacement of stale build output, and direct repacking.

## End-to-end tests

[`e2e/`](./e2e/) contains the headless CLI and remote procedure call (RPC) tests. They start Sandpiper processes with an isolated environment and, for model turns, a scripted local provider. Keep this lane small: an end-to-end test proves something that only a real process shows.

See [`e2e/README.md`](./e2e/README.md).
