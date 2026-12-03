# Headless CLI tests

An end-to-end test starts Sandpiper to check a process boundary. Use the [session harness](../testing/session-harness.ts) to test the extensions that run inside the process. See [Testing](../../docs/dev/testing.md) for the test lanes.

| Test                                                            | Process boundary                                                                                                                                                      |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Packed CLI](../packedCli.e2e.test.ts)                          | Install the tarball offline, then run `--version`, a print turn, and the prompt diagnostic through both sets of runtime commands.                                     |
| [Identity flag](identity-resume.e2e.test.ts)                    | The CLI parses `--identity` and gives it to the first model request.                                                                                                  |
| [Inherited secrets](secret-inheritance.e2e.test.ts)             | A fresh CLI hides parent exports from an extension factory and from a shell tool.                                                                                     |
| [RPC and Tattler cleanup](tattler-endpoint-cleanup.e2e.test.ts) | The RPC command, tool result, and model reply cross the JSONL stream. An actual process exit removes the previously observed socket, even without `session_shutdown`. |
| [Isolation canary](config-isolation-canary.e2e.test.ts)         | An unpinned, keyless prompt loads an explicit probe but cannot load a planted ambient configuration or complete a turn.                                               |

## Isolation

Use [`createIsolatedEnvironment`](harness.ts) to prepare child environments. It carries over `PATH` for the toolchain and otherwise starts with explicit test variables. It sets both `SANDPIPER_CODING_AGENT_DIR` and `PI_CODING_AGENT_DIR`, `HOME`, the temp and XDG directories, and Git and jj configuration. The runtime directory must have a short path because Unix sockets have a small path limit on macOS. Do not pass the test worker's environment directly to a child.

Use `sourceArgs` for source CLI tests. It passes `--offline` and `--no-session`. Add `mockProviderArgs` for model turns so Pi cannot select an ambient provider. The [mock provider](mock-provider.ts) registers Pi's network-free faux provider. Tests can supply a JSON script of text and tool calls, or record the model's request context. The canary deliberately omits the mock and the provider pin. It can safely do so because the child has no inherited credentials and cannot see the real agent directory or home.

A past ad hoc test set only `PI_CODING_AGENT_DIR`. Ambient branding made Pi honor `SANDPIPER_CODING_AGENT_DIR` instead, and it used real configuration. Set both names; do not add a network interception layer. See the [incident record](../../.sandpiper/archive/agent-249-headless-cli-integration-harness-design.md) for details.

Use [`runCli`](run-cli.ts) for one-shot commands. It gives print mode EOF on stdin. The RPC test needs a live pipe and a typed exit status. It sends one command, waits for exit, and parses every line of stdout as JSON. Pi's `RpcClient` can run Sandpiper but merges its supplied environment into the caller's environment and ignores non-JSON lines. It also does not expose the child exit code. The test owns the spawn so it can check these boundaries.

## Run the lane

```sh
bun run build
bun run test:vitest -- --project e2e
```

Vitest runs under Bun. The packed test starts the installed launchers directly (Node.js) and through `bun <path-to-launcher>`. See [Build workflows](../../docs/dev/build-workflows.md#pack-the-cli) for both forms.
