# Environment Variable Handling

Guidelines for reading and writing environment variables in Sandpiper.

## Overview

Sandpiper mirrors `PI_*` environment variables into the `SANDPIPER_*` namespace (and vice versa). This allows users to configure the agent using either namespace while keeping internal code consistent.

## The Mirroring Model

At startup, the Sandpiper CLI runtime performs two-phase mirroring:

1. **PI → SANDPIPER** — When a `SANDPIPER_*` var is not already set
2. **SANDPIPER → PI** — Unconditionally, so Sandpiper overrides win

This means:

- Users can set either `SANDPIPER_OFFLINE=1` or `PI_OFFLINE=1` — both work
- If both are set, `SANDPIPER_*` wins
- After startup, both names hold the same value, so internal code reads `process.env` directly

## Inherited secret exports

Each Sandpiper entrypoint removes inherited extension exports before mirroring or loading Pi. `SANDPIPER_ONEPASSWORD_EXPORTS` and `SANDPIPER_GITHUB_EXPORTS` hold comma-separated variable names, not values. Sandpiper removes the listed names, their mirror aliases, and the markers. If 1Password owns either half of a numbered Git config entry, Sandpiper removes the whole pair and renumbers the remaining entries. Other programs inherit the environment as usual.

`SANDPIPER_GITHUB_ORIGINALS` holds only the previous `GIT_CONFIG_GLOBAL` and `JJ_CONFIG` values, if set. After removing the inherited exports, Sandpiper restores those paths. It does not restore the exported GitHub tokens or record any variables owned by 1Password. These markers are never mirrored.

## Journal directory

Before loading Pi, providers, extensions, or tool children, both Sandpiper entrypoints default `AGENT_JOURNAL_DIR` to the absolute launch directory's `.sandpiper`. Any supplied value, including an empty or relative value, is preserved exactly. This variable has no `PI_*` or `SANDPIPER_*` alias.

The default stays anchored when a child changes cwd. For intentional work in another project, select its directory with Journal's explicit `--dir`. The standalone Journal fallback remains `.agent-journal` under invocation cwd. See [Journal](../features/journal.md).

## Reading Environment Variables

### Read `process.env` Directly

Mirroring finishes before any extension loads. After that, `SANDPIPER_X` and `PI_X` hold the same value for every mirrored variable, so read whichever name fits the code:

```typescript
const debug = process.env.SANDPIPER_DEBUG === "1";
```

Pi can rewrite a `PI_*` variable that it owns during its own startup. For example, `--offline` and `PI_OFFLINE=true` both make Pi set `PI_OFFLINE=1`, while `SANDPIPER_OFFLINE` keeps the original text or stays unset. Code that asks what Pi is doing reads the name Pi itself reads:

```typescript
const offline = process.env.PI_OFFLINE === "1";
```

### Runtime-owned Variables

The package/version variables below are set by the Sandpiper runtime and are not normal mirrored user configuration:

| Variable                         | Purpose                                                           | Read with                                    |
| -------------------------------- | ----------------------------------------------------------------- | -------------------------------------------- |
| `SANDPIPER_CODING_AGENT_PACKAGE` | Path to the Sandpiper package root, including shipped public docs | `process.env.SANDPIPER_CODING_AGENT_PACKAGE` |
| `PI_CODING_AGENT_PACKAGE`        | Path to the wrapped pi-coding-agent package root                  | `process.env.PI_CODING_AGENT_PACKAGE`        |
| `PI_CODING_AGENT_VERSION`        | Pi version string                                                 | `process.env.PI_CODING_AGENT_VERSION`        |
| `PI_PACKAGE_DIR`                 | Root Sandpiper product package for metadata and documentation     | `process.env.PI_PACKAGE_DIR`                 |

`SANDPIPER_CODING_AGENT_PACKAGE` and `PI_CODING_AGENT_PACKAGE` deliberately have different meanings. Do not mirror one into the other.

Both source and built entrypoints resolve the root Sandpiper product before importing Pi. `SANDPIPER_STANDALONE_PACKAGE_DIR` overrides the metadata package. The product ships no built-in skills, prompt templates, or custom themes. User, project, settings-configured, and package resources still load through Pi.

```typescript
// ✅ Correct for runtime-owned package roots
const sandpiperPackagePath = process.env.SANDPIPER_CODING_AGENT_PACKAGE;
const piPackagePath = process.env.PI_CODING_AGENT_PACKAGE;

// ✅ Correct for mirrored user configuration
const debug = process.env.SANDPIPER_DEBUG === "1";
```

## Writing Environment Variables

### Setting Variables for Subprocesses

When spawning subprocesses, you may need to set env vars:

```typescript
import { spawn } from "node:child_process";

// Propagate both namespaces for subprocess compatibility
const env = {
  ...process.env,
  SANDPIPER_OFFLINE: "1", // Sandpiper namespace
  PI_OFFLINE: "1", // Pi namespace (for backwards compat)
};

const proc = spawn("pi", ["--offline"], { env });
```

### When to Set Both Namespaces

Set both `SANDPIPER_*` and `PI_*` when:

- Spawning Pi subprocesses (they may read either namespace)
- Ensuring backwards compatibility with Pi-only code
- Debugging (explicit is clearer than implicit mirroring)

## Configuration Path Resolution

Both names can set the profile. In `sandpiper`, `--agent-dir <dir>` overrides both and sets them to the same absolute path before resources load. Code that resolves a config path reads the Sandpiper name:

```typescript
const agentDir =
  process.env.SANDPIPER_CODING_AGENT_DIR ??
  join(homedir(), ".sandpiper", "agent");
```

**Best practice**: Prefer existing env/config resolution paths before adding new path knobs. Don't invent ad hoc overrides when existing config plumbing already covers the case.

## Common Patterns

### Feature Flags

```typescript
if (process.env.SANDPIPER_EXPERIMENTAL_FEATURE === "1") {
  // Enable experimental feature
}
```

### Debug Mode

```typescript
const debug = process.env.SANDPIPER_DEBUG === "1";
if (debug) {
  console.log("Debug mode enabled");
}
```

### Offline Mode

```typescript
if (process.env.PI_OFFLINE === "1") {
  // Disable network requests
  // Pi sets PI_OFFLINE=1 for --offline and for PI_OFFLINE=true
}
```

## Testing

When writing tests, avoid relying on real environment variables:

```typescript
// ❌ Wrong — depends on real env
const offline = process.env.PI_OFFLINE === "1";

// ✅ Correct — parameterize or mock
const offline = process.env.SANDPIPER_TEST_OFFLINE === "1";
```

For tests that need specific env vars:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";

describe("offline mode", () => {
  beforeEach(() => {
    process.env.SANDPIPER_OFFLINE = "1";
  });

  afterEach(() => {
    delete process.env.SANDPIPER_OFFLINE;
  });

  it("disables network requests", () => {
    // Test with offline mode enabled
  });
});
```

## Related Documentation

- [Pi extension development](./pi-extension-development.md) — Where Pi runtime behavior fits into Sandpiper
