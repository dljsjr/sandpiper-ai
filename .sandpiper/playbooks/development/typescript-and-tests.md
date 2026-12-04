---
name: TypeScript, Tests, and Verification
read_when: writing TypeScript, changing tests, running checks, verification, linting, code quality, Vitest, Biome, strict TypeScript
---

# TypeScript, Tests, and Verification

## TypeScript Rules

- Use `strict: true` TypeScript.
- Do not use `any`.
- Do not use `@ts-ignore` or `@ts-expect-error` without explicit justification.
- Prefer `interface` for object shapes.
- Use `readonly` where mutation is unnecessary.
- Keep application code runtime-agnostic between Node and Bun unless the code is explicitly dev tooling.

## Testing Rules

Read `docs/dev/testing.md` before you write or move a test. It defines the four lanes, their suffixes, and the lint gate. The design and the migration plan are in `.sandpiper/docs/specs/test-suite-overhaul/`.

- Use Vitest for tests.
- Test-first for bugs: reproduce with a failing test before fixing.
- Test behavior through injected dependencies. A function takes what it touches (commands, environment, network, paths) as parameters, and the test passes a fake that keeps real behavior over in-memory state. Never replace modules.
- Assert on typed values. Assert on wording only in the test of the function that renders it, or when the text is the product, such as the system prompt.
- Do not write a test that starts the CLI to check behavior a unit test can check. If a behavior seems to need a child process, the production code is missing a seam: add the seam.
- Do not stub `ExtensionAPI` by hand. Run the extension in a real Pi session in the test process.
- For layout across UI components, prefer Pi's `InteractiveMode.init()` with an injected `Terminal` over a real PTY. For the first test of this kind, export an unbound runtime builder from `devtools/testing/session-harness.ts`. Call `stop()` and dispose the runtime after the test. This is a contract test while Pi probes real tools during initialization. Do not call `run()` or take an exit path in the test process. Use the terminal lane for OS terminal behavior, including real keyboard input, resize, and terminal restore on exit.
- Never add a file to the legacy allowlist in `biome.json` or `devtools/lint/*.grit`. If a lint gate rule blocks you, fix the boundary, or ask the user.
- Tests must not touch real user or installed production state (`~/.sandpiper`, `~/.pi`, installed shell integrations, real agent config).
- Parameterize the concrete resource under test, not a generic ancestor like `homedir()`. On Bun, stubbing `HOME` does not move `os.homedir()`.
- Prefer existing env/config resolution seams over test-only knobs.

## Verification Commands

| Need                               | Command                                |
| ---------------------------------- | -------------------------------------- |
| Typecheck + lint + Knip + Markdown | `bun check`                            |
| Safe auto-fix                      | `bun run check:biome-check --write`    |
| Check Markdown                     | `bun run check:markdown`               |
| Format Markdown                    | `bunx prettier <path> --write`         |
| Unit lane                          | `bun run test:unit`                    |
| Focused Vitest                     | `bun run test:vitest -- <testpath>`    |
| Contract lane on Node              | `bun run test:contract:node`           |
| Terminal lane after building       | `bun run test:vitest -- --project pty` |
| Full suite                         | `bun run test`                         |

Prettier checks Markdown with the exclusions in `.prettierignore` and `.gitignore`. Do not format historical archives, Journal, task data, or generated output.

One root `vitest.config.ts` owns all projects, one for each lane. The default timeouts are 5 seconds for unit, 15 seconds for contract, and 30 seconds for end-to-end and terminal. Do not raise a unit test's timeout to make it pass: a slow unit test is doing work that belongs behind a fake.

`bun check` output must be clean: zero errors and zero warnings. Use targeted tests while developing, then run the appropriate gate for the touched area.
