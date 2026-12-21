# Sandpiper Core

Shared core utilities used across Sandpiper CLI modules and extensions. Framework-independent — no pi imports.

## Modules

| Module                                     | Description                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| `host.ts`, `node-host.ts`                  | Process and Fetch API port and its production adapter                               |
| `session-continuity.ts`                    | Set `SANDPIPER_SESSION_ID` and `SANDPIPER_SESSION_FILE` for a session               |
| [`system-prompt.ts`](src/system-prompt.ts) | Resolve the product template directory and load its Markdown files                  |
| `utils.ts`                                 | Small shared helpers (`withTimeout`, `errorMessage`, `isRecord`, session short IDs) |

The background-process and monitor implementations live in [pi-background](https://git.dougstephen.dev/sandpiper/pi-background). Hidden message formatting and delivery come from [pi-system-notifications](https://git.dougstephen.dev/sandpiper/pi-system-notifications). The renderer, template syntax, source maps, skill-tool reachability, `USER.md` loading, and version-control detection live in [pi-system-prompt-ext](https://git.dougstephen.dev/sandpiper/pi-system-prompt-ext). Sandpiper owns and loads its template files.

## System prompt templates

`system-prompt/` holds the Markdown templates that contain all of Sandpiper's system prompt prose, one file per XML section. They are read at run time and packed with the CLI. See the [system prompt spec](../../.sandpiper/docs/specs/sandpiper-system-prompt.md#templates) for the placeholder syntax and the section manifest.

## Build

Core exposes source TypeScript. It does not emit separate JavaScript or declarations. From the repository root:

```bash
bun run build  # Bundle the product, including core source
bun run test:vitest -- packages/core
```

## Usage

Extensions import the owning source module by relative path:

```typescript
import { errorMessage } from "../../packages/core/src/utils.js";
```

Core has no package manifest or barrel. Runtime imports and type checking use the same source modules. Extensions do not need a generated core `dist/` directory.
