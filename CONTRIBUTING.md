# Contributing to Sandpiper

Thanks for working on Sandpiper. This guide covers the local development workflow; feature and architecture details live in the docs linked below.

## Get the repo ready

```bash
git clone https://github.com/dljsjr/sandpiper-ai.git
cd sandpiper-ai
bun install
bun run build
```

Sandpiper tracks its work in Trail, in the `refs/trail/data` ref. Maintainers create and update the tasks, because a pull request cannot carry changes to that ref. To read them locally, install the `trail` CLI and run `trail sync`.

Sandpiper pins Bun 1.4.4 for package management and scripts. Run installs from the repository root. One root manifest and lockfile own all dependencies. Installation only installs dependencies. `bun run build` writes both commands and shared chunks under root `dist/`.

## Development checks

Use these commands while developing:

```bash
bun check                         # Type-check + lint + unused code/dependency + Markdown checks
bun run test:unit                 # Unit lane, for the inner loop
bun run test:vitest -- <testpath> # Focused Vitest run
bun run test                      # Full gate: every lane on Bun, contract lane on Node
```

Do not use bare `bun test` as the repository health gate; it invokes Bun's test runner, not the Vitest suite configured for this repo. The full gate also needs a [supported Node.js version](docs/dev/build-system.md#cli-tarball) and npm on `PATH`.

Tests are split into lanes by filename suffix, and `bun check` enforces what each lane can touch. Read [Testing](docs/dev/testing.md) before you add a test.

## Version control

This repository uses Jujutsu (`jj`). Use `jj` commands for local version-control operations even though the repository is Git-backed.

## Repository map

| Path          | Purpose                                                                        |
| ------------- | ------------------------------------------------------------------------------ |
| `docs/`       | Public Sandpiper documentation                                                 |
| `packages/`   | CLI and shared core source modules                                             |
| `extensions/` | Sandpiper-owned extensions and integration tests for bundled capabilities      |
| `devtools/`   | Test environment, lint gate rules, end-to-end tests, and build regressions     |
| `.sandpiper/` | Project-local agent state, tasks, playbooks, active specs, notes, and archives |

## Useful docs

- [Documentation home](docs/README.md)
- [Build workflows](docs/dev/build-workflows.md)
- [Build system reference](docs/dev/build-system.md)
- [Environment variables](docs/dev/env-vars.md)
- [Pi extension development](docs/dev/pi-extension-development.md)
- [Bundled extension packages and source repositories](extensions/README.md)
- [Directory layout](docs/concepts/directory-layout.md)

## Documentation changes

Documentation under `docs/` follows the [Diátaxis](https://diataxis.fr/) framework. A page should have a clear job: tutorial, how-to guide, reference, or explanation. If a page starts mixing jobs, split it and link between the pieces.

Keep public docs direct and natural. Agent-operational guidance belongs in `.sandpiper/playbooks/`; active internal specs and design notes belong in `.sandpiper/docs/`; completed or superseded material belongs in `.sandpiper/archive/`.

`bun check` includes Prettier checks for Markdown. To format a Markdown file, run:

```bash
bunx prettier path/to/file.md --write
```

Prettier reads `.gitignore` and `.prettierignore`. It skips historical archives, Journal, tasks, and ignored output.

## Code style

- TypeScript with `strict: true`
- No `any`
- No `@ts-ignore` or `@ts-expect-error` without explicit justification
- Prefer `interface` for object shapes
- Use `readonly` where mutation is unnecessary
- Keep runtime code portable between Node and Bun unless it is explicitly dev tooling

Use safe auto-fixes when appropriate:

```bash
bun run check:biome-check --write
```

## Pull requests

1. Keep each pull request to one focused change.
2. Keep changes surgical.
3. Update docs when behavior changes.
4. Run the relevant checks and include them in the PR notes.
5. Write commit subjects as `type(scope): Capitalized summary`, for example `fix(background-process): Stop managed process groups`.
6. When the change belongs to a task, put its key in the commits (`Refs: AGENT-123`) or the PR description. Use `Closes: AGENT-123` when the change finishes the task.
7. If you find work that needs tracking, describe it in the PR description. A maintainer decides whether to track it.
