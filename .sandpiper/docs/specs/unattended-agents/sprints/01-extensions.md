# Sprint 1: the onepassword and github extensions

Status: started 2026-11-29. Task: AGENT-343. Design: [../sdd.md](../sdd.md).

## Goal

Both inline extensions work end to end against fakes, and they work together through the secret channels. No real 1Password account or GitHub App is needed for the automated demo.

## Demo

The automated demo is the acceptance test. It runs in the test suite with fakes:

1. A fake 1Password client serves one Environment and two secret references. The `onepassword` extension exports the Environment variables into `process.env` and masks their values in a tool result.
2. A fake GitHub API serves an installation token. The `github` extension gets the App private key and the signing key through `sandpiper:secret-request`, exports the token, and points `GIT_CONFIG_GLOBAL` and `JJ_CONFIG` at its generated configuration.
3. An agent session makes a commit with jj and runs `jj git push` to a local bare repository over HTTPS, using a fake `gh` credential helper. The pushed commit has the bot as author and the maintainer as committer. `ssh-keygen -Y verify` accepts its signature.
4. A session that resumes with `--session <id>` and no flags gets the same configuration.

The live demo runs after the human setup in the SDD. It is the PRD success criteria 1 and 2.

## Scope

In scope:

- `extensions/onepassword/`: Keychain token, Environment export, secret resolution on the request channel, masking on the mask channel and in `tool_result`, and settings-only configuration.
- `extensions/github/`: identity configuration, App JWT and installation token with refresh, `GH_TOKEN`, the Git config selected by `GIT_CONFIG_GLOBAL`, the jj overlay in `JJ_CONFIG`, the temporary signing key, the `--github-identity` flag and its persistence.
- Registration of both extensions in `packages/cli/sandpiper_resources.ts`, and their flags in the flag inventory test.
- User documentation for both extensions.

Out of scope:

- birdup changes.
- The human setup in 1Password and GitHub.
- A shared token cache across Sandpiper processes.

## SDD sections

"Data flow", "Components", "Contract between the extensions", and "Configuration".
