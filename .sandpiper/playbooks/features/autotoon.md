---
name: AutoTOON
read_when: AutoTOON, JSON to TOON, token optimization, tool_result conversion, autotoon extension
---

# AutoTOON

Read this before changing JSON→TOON conversion or AutoTOON adapters.

## Key Rules

- Work in [pi-autotoon](https://git.dougstephen.dev/sandpiper/pi-autotoon) to change the transform or Pi adapter. Sandpiper imports the factory in `packages/cli/sandpiper_resources.ts` and keeps `extensions/autotoon/autotoon.test.ts` for integration coverage.
- Keep prompt/capability guidance separate from conversion unless the task explicitly reintroduces guidance injection.
- Preserve size gates and length-guard behavior unless tests are updated to cover the change.

## References

- Public feature overview: `docs/features/autotoon.md`
- Technical architecture: `docs/features/autotoon-architecture.md`
