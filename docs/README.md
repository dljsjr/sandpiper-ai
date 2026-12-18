# Sandpiper Documentation

Sandpiper is a local coding-agent workspace built on Pi. It adds AutoTOON conversion, peer messaging between sessions, and web fetch and search tools.

## Start here

- [Repository README](../README.md) - what Sandpiper is and how to run it.
- [Contributing](../CONTRIBUTING.md) - local development workflow and checks.
- [Directory layout](concepts/directory-layout.md) - how global and project `.sandpiper` directories are organized.
- [Context files](concepts/context-files.md) - `AGENTS.md`, `CLAUDE.md`, and Sandpiper's `USER.md`: what each holds and where Sandpiper finds it.

## Features

- [1Password](features/onepassword.md) - load keys without desktop approval on macOS.
- [AutoTOON](features/autotoon.md) - automatic JSON-to-TOON conversion for token efficiency.
- [Compaction and branch summaries](features/summaries.md) - which skills left context, and where to recall the earlier conversation.
- [GitHub identity](features/github-identity.md) - set up a GitHub App and signing key for an agent.
- [Journal](features/journal.md) - optional standalone continuation notes.
- [Reminders](features/reminders.md) - wake the agent at a set time or interval.
- [Scripted monitors](features/monitors.md) - run a check on a timer or react to process, file, or stream events.

## Development

- [Build workflows](dev/build-workflows.md) - choose the right build or verification command after a change.
- [Build system reference](dev/build-system.md) - the root product, runtime dependencies, and generated output.
- [Testing](dev/testing.md) - test lanes, the test environment, and the lint gate.
- [Environment variables](dev/env-vars.md) - `SANDPIPER_*` / `PI_*` mirroring and config lookup.
- [Pi extension development](dev/pi-extension-development.md) - how Sandpiper uses Pi extension surfaces and where to check Pi API docs.
- [Cross-extension prompt contributions](dev/prompt-contributions.md) - lifecycle-based coordination for extensions contributing system prompt content.

## Package and extension entrypoints

- [Packages](../packages/README.md)
- [Extensions bundled with Sandpiper and available in stock Pi](../extensions/README.md)

Agent operating rules for this repository live in [AGENTS.md](../AGENTS.md) and `.sandpiper/playbooks/`; they are separate from the public documentation.
