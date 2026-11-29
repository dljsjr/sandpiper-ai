# Unattended agent identity: software design

Status: sprint 1 built, in review, 2026-11-29. Task: AGENT-343. Requirements: [prd.md](prd.md). Sprint: [sprints/01-extensions.md](sprints/01-extensions.md).

## Summary

Two new inline extensions give Sandpiper unattended secrets and per-identity GitHub identities:

- The `onepassword` extension reads a 1Password service account token from the macOS login Keychain. Sandpiper's startup code loads one 1Password Environment into the process environment before Pi starts. The extension resolves secret references for other extensions and masks secret values in tool output.
- The `github` extension acts as one GitHub App for each agent identity. It exports a short-lived App token, configures `git` and `jj` through environment variables, and signs pushed commits with a signing key for that identity.

After startup, child processes see only ordinary environment variables. Nothing in this design asks for a 1Password approval.

## Terms

- Service account: a 1Password identity for automation. It authenticates with a token, not with the desktop app.
- 1Password Environment: a set of named variables in 1Password, for example `BRAVE_API_KEY`.
- Secret reference: a 1Password address of one field, in the form `op://<vault>/<item>/<field>`.
- Agent identity: one agent persona, for example Piper, Roux, or bare Sandpiper.
- Installation token: a GitHub App token for the repositories where the App is installed. It expires after one hour.
- Bot address: the commit email of an App's bot account, `<bot-user-id>+<app-slug>[bot]@users.noreply.github.com`.

## Constraints

These facts bound the design. They are correct as of 2026-11-29.

- A service account cannot read the Personal, Private, or default Shared vault.
- The access of a service account is fixed at creation. To grant another vault or Environment, you must create a new service account.
- A service account can read an Environment, but only if you create the service account in the web wizard on 1Password.com. `op service-account create` grants vaults only.
- The daily request limit for all service accounts is 1,000 for the 1Password and Families plans, and 5,000 for Teams. The hourly limit is 1,000 reads for each token. `op read` costs 3 requests with names and 1 request with IDs.
- Pi runs a `!command` in `models.json` at each request and does not cache the result. A service account behind `!op read` uses the daily limit in less than one hour.
- `models.json` values and Sandpiper settings support `$NAME` interpolation from the process environment.
- Locally mounted `.env` files of 1Password Environments need the desktop app and an approval, and they lock when 1Password locks. This design does not use them.
- A GitHub App's bot account cannot hold a signing key. GitHub compares a signature with the keys of the committer's account.
- jj runs `git` for push and fetch (`git.subprocess = true`). `JJ_CONFIG` accepts a list of paths. A `[[--scope]]` table with `--when.commands = ["git push"]` applies only during `jj git push`.
- jj's sign-on-push rewrites the commit. The rewrite keeps the author and sets the committer from the current `user` configuration. A local test on 2026-11-29 confirmed this behavior.
- Pi runs file-backed extension factories before Sandpiper's inline factories. All factories finish before the first `session_start` event.
- In a factory, `pi.getSettings()` throws and `pi.getFlag()` returns only defaults. Saved session entries are not available either. An extension can read its configuration at `session_start` at the earliest.
- Pi checks provider authentication before `session_start`. It evaluates `$NAME` when it builds its authentication snapshot (`configuredRequestAuthStatus`), and it selects the saved or default model against that snapshot. A probe on 2026-11-29 showed that a key exported at `session_start` is too late: Pi selected another model or reported no models. The same key exported before `main()` worked.
- Pi applies `--agent-dir` at the first line of `main()`. Code that runs before `main()` must apply it too, or it reads the settings of the wrong profile.
- The `tool_result` event can replace the content of a tool result before the model receives it.

## Data flow

### Startup

1. Before `main()`, `packages/cli/sandpiper_standalone.ts` removes the variables that a parent Sandpiper process exported (see "Inherited environment"). Then it mirrors the `PI_*` and `SANDPIPER_*` variables.
2. It applies `--agent-dir` with Pi's own `applyAgentDirArg`, re-exported by the local patch, and passes the original arguments to `main()` later. Then `packages/cli/onepassword_bootstrap.ts` reads the `onepassword` settings for the launch directory with Pi's `SettingsManager`. It uses the project settings only when Pi's trust store holds a saved, explicit allow for that directory and `--no-approve` is absent. It skips the load for `--help`, `--version`, and offline mode.
3. It reads the service account token with `security find-generic-password -w` and creates a 1Password SDK client. The token stays in memory and does not go into the environment.
4. It loads the variables of the configured Environment and writes them into `process.env`. Pi's authentication snapshot, Pi itself, and every later child process see them.
5. The inline `onepassword` factory shares the client and the loaded state through a module-level singleton. It registers the request handler and the masks.
6. At `session_start`, the `github` extension reads the identity configuration. It asks for the App private key and the signing key on the request channel.
7. It gets an installation token and writes the environment that `gh`, `git`, and `jj` read. It writes the signing key to a temporary file that only the user can read.
8. Both extensions register every secret value with the masking filter of the `onepassword` extension.

The Environment loads once per process. A session switch or `/reload` creates new extension instances, which reuse the loaded state. The `github` extension keeps its keys and its installation token in a module-level cache keyed by the identity configuration, so a session switch does not mint a new token.

### During the session

- Pi resolves `"apiKey": "$VULTR_INFERENCE_API_KEY"` from `process.env` at each request. This makes no 1Password request.
- A shell command such as `gh pr view` or `git push` reads `GH_TOKEN` and the `GIT_CONFIG_*` variables from its inherited environment.
- The `github` extension gets a new installation token before the current one expires, and writes it into `process.env`. Child processes that start after the refresh get the new token.
- The masking filter replaces registered values in each tool result with `[masked:<NAME>]`.

### Push

1. The agent runs `jj git push`.
2. The `[[--scope]]` table for `git push` sets `user` to the maintainer's committer name and email.
3. Sign-on-push rewrites the agent commits. The bot stays the author, the maintainer becomes the committer, and the identity's signing key signs the commit.
4. `git` connects over HTTPS with the installation token. GitHub records the bot as the pusher and marks the commit Verified.

## Components

### `onepassword` extension

Location: `extensions/onepassword/`, with the startup code in `packages/cli/onepassword_bootstrap.ts`.

Responsibilities:

- Token source. It reads the token from the login Keychain with the `security` command. The Keychain item is created by `security`, so `security` can read it without a prompt while the user is logged in. The service name of the item is configurable.
- Environment export. Before `main()`, it loads one Environment and writes each variable into `process.env`. If a variable is already set, the Environment value replaces it. The Keychain read has a 5-second limit, and each SDK step has a 10-second limit, because SDK 0.5.0 cannot cancel a call.
- Secret resolution. It resolves secret references for any extension over the event bus (see "Contract between the extensions"). Resolved values do not go into the environment.
- Masking. It keeps a list of secret values and their names. A `tool_result` handler replaces each value in text content with `[masked:<NAME>]`. Values shorter than 8 characters are not masked, because short values produce false matches.
- Resume. It has no flag. Its configuration comes from the settings of the launch directory, and a resumed session starts in the same directory and profile.

Behavior without configuration: the extension does nothing. It makes no request and changes no environment variable.

Behavior on failure: if the token or the Environment cannot be read, the extension shows one error in the TUI, or on stderr when no session starts, and continues without secrets. Pi then reports missing provider keys as usual. The extension does not claim secret requests after a startup failure.

The `sandpiper-system-prompt` diagnostic never runs the startup code, and the inline factory is inert there.

### `github` extension

Location: `extensions/github/`.

Responsibilities:

- Activation. Activation runs at `session_start`, and also at the first `input`, turn, tool call, user shell command, or summary that comes before it, so an early turn gets the identity. The jj working-copy author change is the last step, after every other step succeeded. In offline mode the extension does not use the network, so a configured identity without valid material from the same process cannot activate.
- Activation failure. If a configured identity cannot activate, the extension removes or restores every variable that it set, hands back the working copy (see "Working-copy author"), deletes the key file, and shows one error with `ctx.ui.notify`: the identity, the reason without secret values, and that Git and gh use their normal credentials. The session continues with the stock credentials. The extension tries again only at a later `session_start`. The TUI and RPC show the error. Print and JSON modes do not show extension notifications.
- Identity configuration. At activation, it reads the App ID, the bot user ID and slug, the private key reference, the committer name and email, the signing key reference, and an installation ID or a repository. With a repository and no installation ID, it finds the installation with `GET /repos/{owner}/{repo}/installation` and limits the token to that repository.
- App token. It signs a JWT with the App private key (RS256, through Node's `crypto`, no extra dependency). It exchanges the JWT for an installation token and refreshes the token 5 minutes before expiry. It exports the token as `GH_TOKEN` and `GITHUB_TOKEN`.
- Git configuration. It writes `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, and `GIT_CONFIG_VALUE_<n>` with these entries:
  - `credential.https://github.com.helper` with an empty value, to remove the helpers from the user configuration, then an inline helper that prints `$GH_TOKEN`.
  - `url.https://github.com/.insteadOf` for the scp, `ssh://`, and `ssh://…:22` forms of GitHub URLs, so SSH remotes use HTTPS. For each installation owner, an identity rule with a longer prefix (`https://github.com/<owner>/`) wins over a user rule that rewrites `https://github.com/` to SSH.
  - `gpg.format = ssh`, `gpg.ssh.program = ssh-keygen`, `user.signingkey = <temporary key file>`, and `commit.gpgsign = true`, for commits made with plain `git`.
- SSH guard. It sets `GIT_SSH_COMMAND` to a POSIX shell script in the session directory. The script finds the effective destination with the literal `ssh -G`, Git's arguments, and the plain OpenSSH options of a configured ssh command. It refuses `github.com`, every `*.github.com` host, and every destination that it cannot classify. For other hosts, it runs the SSH command that was configured before activation, with the original arguments. It never runs an opaque custom SSH command to classify a destination.
- Commit identity for plain `git`. It sets `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` to the bot, and `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` to the maintainer.
- jj configuration. It writes an overlay file and appends it to `JJ_CONFIG`, after the user's own configuration paths. It keeps an explicit `JJ_CONFIG`. Otherwise it reads the default paths with `jj config path --user`, which can return more than one path. The overlay contains:
  - `user.name` and `user.email` set to the bot.
  - `signing.backend = "ssh"`, `signing.key = <temporary key file>`, `signing.backends.ssh.program = "ssh-keygen"`, and `signing.behavior = "drop"`.
  - `revsets.git-sign-on-push = 'author_email(exact:"<bot address>") & ~signed()'`.
  - A `[[--scope]]` table with `--when.commands = ["git push"]` that sets `user` to the maintainer.
- jj checks. Activation refuses when `JJ_USER` or `JJ_EMAIL` is set in the environment, because environment values beat the push scope. It refuses when repository or workspace configuration sets `user.name`, `user.email`, `signing.backend`, `signing.key`, `signing.behavior`, `signing.backends.ssh.program`, or `revsets.git-sign-on-push`. Other keys, for example `signing.backends.ssh.allowed-signers`, are allowed.
- Working-copy author. If `@` is empty, has no description, and has another author, activation sets its author to the bot with `jj metaedit`, guarded by an exact revset for that revision. If the guard misses, for example because a human edit arrived in between, or if `@` has content or a description, activation starts a new bot-owned change with `jj new`. It never changes the author of human work. On a fallback (a failed switch or reload, or token expiry), the extension hands the working copy back: if `@` is still the exact untouched revision that it reauthored, it restores the stock author. Otherwise, if `@` still belongs to the bot, it starts a new change with the stock author and leaves the bot's work as it is. If a human already took over `@`, it changes nothing. A handback that fails is kept and tried again at a later session boundary.
- Signing key. It writes the private signing key to a file with mode 0600 in a directory (mode 0700) for the process, and deletes the directory at `session_shutdown` and at process exit. After a `SIGKILL`, the directory stays until a later launch reaches VCS activation and finds that the owning process is gone.
- Inherited environment. Both extensions list the names of the variables that they export in non-secret markers: `SANDPIPER_ONEPASSWORD_EXPORTS` and `SANDPIPER_GITHUB_EXPORTS`. `SANDPIPER_GITHUB_ORIGINALS` records presence and path information that cleanup needs, for example the SSH command that the guard replaced, and never a 1Password value. Before environment mirroring, a child Sandpiper process removes the listed variables and their `PI_` aliases. It compacts the remaining `GIT_CONFIG_KEY_<n>`/`VALUE_<n>` pairs and sets `GIT_CONFIG_COUNT` to the number that remains. From `JJ_CONFIG`, it removes the owned overlay path and the entries before it that the parent added: the discovered default paths and paths that 1Password owns. It keeps paths that a launcher added. If no path remains, it unsets `JJ_CONFIG`, so the child finds its own defaults. The markers are exempt from mirroring. Programs that are not Sandpiper keep normal inheritance.
- Token refresh failure. It shows a warning with `ctx.ui.notify`, keeps the previous token, and tries again after one minute. If the token expires before a refresh succeeds, the extension restores the stock environment and shows one error.
- Resume. It stores the resolved path of its identity file with the session, never key material or a token. An explicit flag at process start replaces the stored path. `/new` uses the flag from the command line, and a resume uses the stored path of the selected branch.

Behavior without configuration: the extension does nothing.

### Contract between the extensions

The extensions communicate through `pi.events`, the event bus that Pi shares between all extensions in a runtime. One shared module holds the channel names and the payload types, in the same way as `SANDPIPER_PROMPT_CONTRIBUTION_CHANNEL` in `extensions/system/prompt-contributions.ts`.

Inline factories run inside the Sandpiper bundle, not through jiti, so a shared module works for the two inline extensions. The design uses the event bus for two reasons:

- File-backed extensions, for example birdup's extensions or the maintainer's packages, load through jiti with `moduleCache: false`. The event bus is the only contract that they can use.
- The two extensions stay independent at run time. Each extension works without the other.

```ts
export const SANDPIPER_SECRET_REQUEST_CHANNEL = "sandpiper:secret-request";
export const SANDPIPER_SECRET_MASK_CHANNEL = "sandpiper:secret-mask";

export interface SandpiperSecretRequest {
  readonly reference: string;
  claim(): void;
  resolve(value: string): void;
  reject(error: Error): void;
}

export interface SandpiperSecretMask {
  readonly name: string;
  readonly value: string;
}
```

Rules for a secret request:

1. Pi's event bus calls handlers synchronously. A provider calls `claim()` before its first `await`.
2. After `emit()` returns, the requester looks at the claim. If no provider claimed the request, the requester uses its fallback. The fallback reads `$NAME` values from the environment and `file:` paths from disk.
3. The `onepassword` extension registers its handler in its factory. File-backed factories run before inline factories, so a file-backed extension must send requests at `session_start` or later. The `github` extension sends its requests at `session_start`.
4. A provider that is still loading claims the request, waits for its own startup, and then resolves the request.

Rules for a mask: any extension can emit a mask payload, and the `onepassword` extension adds the value to its masking filter. Without the `onepassword` extension, nothing is masked.

## Configuration

Each extension reads a section of the effective settings. The effective settings merge the global settings of the agent profile with the project settings of the launch directory, when that directory is trusted. Before `main()`, "trusted" means a saved, explicit allow in Pi's trust store.

| Extension     | Settings section | Flag                       | Values                                                                                                                               |
| ------------- | ---------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `onepassword` | `onepassword`    | none                       | `keychainService`, `environmentId`                                                                                                   |
| `github`      | `github`         | `--github-identity <file>` | App ID, bot user ID, app slug, private key reference, committer name and email, signing key reference, installation ID or repository |

The `onepassword` settings must be readable before `main()`, so they cannot come from a flag. A flag value is stored with a session, and code that runs before `main()` does not know which session opens. Bare Sandpiper uses the global settings. A birdup identity can set its own Environment in `.sandpiper/settings.json` in its workdir: birdup starts Sandpiper in that directory, and herdr and OSC 7577 resume a session in its directory. The workdir must be trusted permanently. A herdr resume does not repeat `--approve`, so without permanent trust the project settings do not apply.

The `github-identity` flag replaces the `github` settings section with the values in its file. It is stored with the session, and the flag inventory test in `packages/cli/sandpiper_resources.test.ts` classifies it as persisted.

## Decisions

### D1. Service account, not the desktop app

The desktop app asks for an approval and locks after a time. A service account uses a token and never asks. The cost is a token on the laptop and a daily request limit.

### D2. Environment export, not a broker

Option considered: a broker in each Sandpiper process that serves secrets over a Unix socket, with wrapper scripts for `gh`, `git`, and the `!command` values. It keeps secrets out of the environment. It was rejected because every consumer must know the socket, and the maintainer asked for transparent behavior. Environment export works like `op run --environment` around the whole session. The cost is that every child process can read every exported variable. The masking filter limits accidental leaks into the transcript.

### D3. `$NAME` references, not `!command`

Pi runs a `!command` at each request without a cache, so `!op read` with a service account uses the daily limit quickly. `$NAME` needs no new syntax, and Environment variable names already have this form.

### D4. Login Keychain for the token

The maintainer chose the login Keychain. Pi's `auth.json` stores plain text and is meant for model providers. Neither location stops a process that runs as the same user.

### D5. One GitHub App for each identity, bot author, maintainer committer

Options considered:

- A machine user for each identity. GitHub allows one machine account for each person, so this does not scale.
- Commits that GitHub creates through its API. They are Verified as the bot, but they change commit hashes and jj change IDs at each push.
- An email alias of the maintainer for each identity. Commits are Verified, but GitHub shows the maintainer as author. The maintainer rejected this option.
- Unsigned bot commits. They are simple, but they fail on branches that require signed commits.

The chosen model puts the bot in the author field and the maintainer in the committer field. A signing key for each identity is registered on the maintainer's GitHub account. GitHub shows both avatars and marks the commit Verified. A key for each identity can be revoked without an effect on the other identities.

### D6. 1Password JavaScript SDK, not the `op` CLI

The SDK resolves secrets in the Sandpiper process, so no child process receives the token. The cost is the size of `@1password/sdk-core` (about 14 MB unpacked, WebAssembly), which Sandpiper must ship as a bundled dependency. The alternative is the `op` CLI with the token in the environment of the `op` process only. It adds no dependency but needs `op` on the machine.

### D7. Inline extensions in Sandpiper

The maintainer chose inline extensions. They ship with Sandpiper and follow the flag persistence rule. Without configuration, both extensions do nothing, so other Sandpiper users are not affected. The contract between them is the event bus, not a shared module, so that file-backed extensions can use the same contract.

### D8. Environment export before `main()`

The first design exported the Environment from the extension. Pi checks provider authentication before any extension can read its configuration, so a model whose key comes from the Environment was not available at startup. Sandpiper's startup code now exports the Environment before `main()`, where it already sets other environment variables. The cost is a second reader of Pi's settings and trust rules outside Pi, and one more re-export in the local patch (`applyAgentDirArg`).

### D9. The Environment is a settings key, not a flag

The maintainer chose a settings key. A flag cannot reach the code before `main()` on resume. Project settings in an identity's workdir give each identity its own Environment, and a resume finds the same settings because it starts in the same directory.

### D10. A failed identity falls back to normal credentials

The maintainer chose a visible fallback over a stop. An earlier version ended the process when a configured identity failed to activate. Now the session continues with the maintainer's normal Git and gh credentials, after one error through Pi's notification API. The cost: in that case, agent work can carry the maintainer's identity, and in print or JSON mode nobody sees the error.

## Trade-offs

- Exported secrets are visible to every child process. In exchange, no consumer needs a wrapper.
- Every agent commit carries the maintainer as committer. In exchange, commits are Verified without API rewrites, and jj change IDs survive the push.
- Sandpiper ships a large dependency. In exchange, the token never reaches a child process.

## Risks and unknowns

- SDK version. The documentation deprecates `environments.getVariables()` on 2026-11-17 and removes it on 2027-01-20. Its replacement is `listSecrets()`. `@1password/sdk` 0.5.0, the newest version on 2026-11-29, has only `getVariables()`.
- Request cost of the SDK. The number of requests for `getVariables()` and `secrets.resolve()` is not documented. Tests with fakes show one Environment call per process. The first live run must measure the charge with `op service-account ratelimit`.
- Bundling. Sandpiper ships `@1password/sdk` 0.5.0 as an external, bundled dependency. Its `@1password/sdk-core` contains a WebAssembly file of about 14 MB. The packed CLI test proves that it installs offline.
- Start order. File-backed extensions see the exported variables, because the export happens before `main()`. They cannot request other secrets before the inline provider registers, so they must request at `session_start` or later.
- Dynamic trust veto. Pi runs `project_trust` extension handlers before it reads a saved trust decision. A handler that later vetoes a saved allow cannot stop the export before `main()`. Exact parity needs a Pi hook after Pi's own trust resolution. This limit is accepted.
- Command-scoped jj overrides. `jj config` does not show `[[--scope]]` tables that apply to another command. A repository or workspace scope for `git push` that changes `user` or `signing` is not detected. This limit is accepted.
- Opaque SSH commands. A custom SSH command that is not a plain ssh command is trusted. It can connect to another destination than the one that the guard classified.
- Key rotation. The `github` cache keeps the keys for the life of the process. A key that changes behind the same reference takes effect after a restart.
- Masking gaps. The live output of a running command in the TUI is not masked. Only the final tool result is masked. Output of `!` commands that the user types is not covered by `tool_result`.
- Sign-on-push range. The overlay signs only bot commits. If an agent pushes a range that also contains unsigned commits of the maintainer, those commits go up unsigned.
- Credential helpers. An empty `credential.helper` value from `GIT_CONFIG_*` removes the helpers of the user configuration. The sprint 1 test proved this against a global helper over HTTPS. A `-c` option on the git command line can still override the environment entries.
- Keychain locking. If the login Keychain is set to lock on sleep or after inactivity, the token read fails.
- Open secret requests. Any extension in the process can request any secret that the service account can read. This adds no access, because every extension runs as the user and can read the Keychain.

## Human setup

The maintainer does these steps once, in 1Password, in GitHub, and on the laptop:

1. Turn on the Environments policy, create the agent Environment, and move the provider keys into it.
2. Create a vault for keys that are files: the App private keys and the signing keys.
3. Create the service account in the web wizard with read access to the Environment and the vault.
4. Store the service account token in the login Keychain with `security add-generic-password`.
5. For each identity, create a GitHub App, install it on the selected repositories, and save its private key in the vault.
6. For each identity, create an SSH signing key, register the public key on the maintainer's GitHub account as a signing key, and save the private key in the vault.
