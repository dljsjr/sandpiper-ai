# Unattended agent identity: software design

Status: sprint 1 built, in review, 2026-11-30. Task: AGENT-343. Requirements: [prd.md](prd.md). Sprint: [sprints/01-extensions.md](sprints/01-extensions.md).

## Summary

Two new inline extensions give Sandpiper unattended secrets and per-identity GitHub identities:

- The `onepassword` extension reads a 1Password service account token from the macOS login Keychain. Sandpiper's startup code loads one 1Password Environment into the process environment before Pi starts. The extension reads the Environment again before agent turns and applies changes. The extension resolves secret references for other extensions and masks secret values in tool output.
- The `github` extension acts as one GitHub App for each agent identity. It exports a short-lived App token and points Git and jj at temporary configuration files that set up transport, authorship, and signing.

Programs started by Sandpiper inherit the configuration paths and token. Nothing in the active identity asks for a 1Password approval.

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
- jj 0.47.1 runs `git` for remote access. `JJ_CONFIG` accepts a list of paths. A `[[--scope]]` table with `--when.commands = ["git push"]` applies only during `jj git push`.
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
6. At the first session, input, tool, or other action gate, `github` reads its identity config and checks for `gh` on `PATH` and conflicting Git and jj environment variables. It requests the App private key and the signing key over the event bus.
7. It exchanges an App JWT for an installation token. It writes the signing key and configs to a private temporary directory, then exports `GIT_CONFIG_GLOBAL`, `JJ_CONFIG`, `GH_TOKEN`, and `GITHUB_TOKEN`.
8. The `onepassword` extension masks the keys, JWT, and installation token in tool results, using masks registered by the `github` extension.
9. Before the first model request, the prompt builder waits for GitHub activation and takes a snapshot of the active bot name and whether 1Password loaded its Environment. It renders [built-in credential sections](../../../../docs/dev/prompt-contributions.md#built-in-credential-sections) only for active capabilities, without variable names or values.

The Environment loads once per process, and the extension reads it again before agent turns (see the `onepassword` component). A session switch or `/reload` creates new extension instances, which reuse the loaded state. The `github` extension keeps its keys and its installation token in a module-level cache keyed by the identity configuration, so a session switch does not mint a new token.

### During the session

- Pi resolves `"apiKey": "$VULTR_INFERENCE_API_KEY"` from `process.env` at each request. This makes no 1Password request.
- Before an agent turn, at most once every five minutes, the `onepassword` extension reads the Environment again. It applies added, changed, and removed variables to `process.env`. The next model request and commands that start later use the new values.
- Git includes the user config and applies the generated rules. Plain Git signs commits at creation when the repository has a matching GitHub remote. Git obtains credentials for GitHub HTTPS from `gh auth git-credential`, which reads `GH_TOKEN`.
- The `github` extension gets a new installation token before the current one expires. Refresh replaces only `GH_TOKEN` and `GITHUB_TOKEN`. It does not rewrite config files.
- The masking filter replaces registered values in each tool result with `[masked:<NAME>]`.
- The system prompt keeps its first credential snapshot. The extension compares the active GitHub identity with the latest notice visible on the selected branch, or with the snapshot if there is no notice. It sends a hidden correction when they differ, including on resume, after `/tree`, and if compaction drops a notice. The correction identifies the active bot or says that Git and gh now use their normal credentials.

### Push

1. The agent runs `jj git push`.
2. The `[[--scope]]` table for `git push` sets `user` to the maintainer's committer name and email.
3. Sign-on-push rewrites the agent commits. The bot stays the author, the maintainer becomes the committer, and the identity's signing key signs the commit.
4. jj delegates transport to Git. Git rewrites standard GitHub SSH URLs to HTTPS and uses the installation token from the `gh` helper. GitHub records the bot as the pusher and marks the commit Verified when its signature matches a key on the maintainer’s account.

## Components

### `onepassword` extension

Location: `extensions/onepassword/`, with the startup code in `packages/cli/onepassword_bootstrap.ts`.

Responsibilities:

- Token source. It reads the token from the login Keychain with the `security` command. The Keychain item is created by `security`, so `security` can read it without a prompt while the user is logged in. The service name of the item is configurable.
- Environment export. Before `main()`, it loads one Environment and writes each variable into `process.env`. If a variable is already set, the Environment value replaces it. The Keychain read has a 5-second limit, and each SDK step has a 10-second limit, because SDK 0.6.0 cannot cancel a call. If authentication or the Environment request fails or times out, the extension waits one second and repeats both steps once with a new client. Errors from these steps keep the SDK's message, with the service account token replaced by `[masked]`.
- Live refresh. In `before_agent_start`, the extension reads the Environment again with the same client, at most once every five minutes. It keeps a snapshot of the variable names and the SHA-256 hashes of their values. It sets each variable that is new or whose hash changed, deletes each variable that is gone, updates `SANDPIPER_ONEPASSWORD_EXPORTS`, and masks the new values. A deleted variable is not restored to a value that the Environment replaced at startup. If the read fails or contains a variable that Sandpiper cannot export, nothing changes and the extension shows a warning. The next read waits a full interval. The same comparison does the first export at startup, with an empty snapshot.
- Secret resolution. It resolves secret references for any extension over the event bus (see "Contract between the extensions"). Resolved values do not go into the environment.
- Masking. It keeps a list of secret values and their names. A `tool_result` handler replaces each value in text content with `[masked:<NAME>]`. Values shorter than 8 characters are not masked, because short values produce false matches.
- Resume. It has no flag. Its configuration comes from the settings of the launch directory, and a resumed session starts in the same directory and profile.

Behavior without configuration: the extension does nothing. It makes no request and changes no environment variable.

Behavior on failure: if the token or the Environment cannot be read, the extension shows one error in the TUI, or on stderr when no session starts, and continues without secrets. Pi then reports missing provider keys as usual. After a startup failure, the extension still claims `op://` requests and rejects them with the startup error, so a requester reports a failed provider instead of a missing one.

The `sandpiper-system-prompt` diagnostic never runs the startup code, and the inline factory is inert there.

### `github` extension

Location: `extensions/github/`.

- Activation runs at `session_start` or the first gate before it, such as input, a turn, a tool call, a user shell command, or a summary. It fails if `gh` is unavailable on `PATH`, or if the session is offline without a valid token cached in this process. It also fails if `JJ_USER`, `JJ_EMAIL`, or any of `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL` is set. These variables override the generated configuration; Sandpiper leaves them unchanged.
- The extension requests both keys through `sandpiper:secret-request`, with the usual `$NAME` and `file:` fallbacks. It signs a JWT with RS256 and exchanges it for an installation token. If only a repository is configured, it first looks up the installation with `GET /repos/{owner}/{repo}/installation`. A configured repository limits the token to that repository. The extension registers masks through `sandpiper:secret-mask`.
- It creates `$TMPDIR/sandpiper-github-<pid>-<random>/` with mode 0700. That directory holds the files below. The token never goes in a file.

#### Git

`GIT_CONFIG_GLOBAL` points to the generated `gitconfig`. In order, that file:

1. Includes the prior `GIT_CONFIG_GLOBAL` if set. Otherwise, it includes the existing files among `$XDG_CONFIG_HOME/git/config` (default `~/.config/git/config`) and `~/.gitconfig`, in that order.
2. Rewrites `git@github.com:` and `ssh://git@github.com/` to `https://github.com/`. For each supported URL form, including HTTPS, it adds longer rules that match the first character of the owner (`a-z`, `A-Z`, `0-9`). These rules beat user rules that match only the URL prefix. The file uses both `insteadOf` and `pushInsteadOf` so the same HTTPS rules apply to fetch and push.
3. Sets `credential.https://github.com.helper` to the empty string to reset earlier helpers for this host, then to `!gh auth git-credential`. The helper reads `GH_TOKEN`.
4. Uses `includeIf "hasconfig:remote.*.url:…"` to include the relative `identity.gitconfig` when any remote uses one of the supported GitHub URL forms. That file sets `author` to the bot and `committer` to the maintainer, enables `commit.gpgSign`, and sets `gpg.format = ssh`, `gpg.ssh.program = ssh-keygen`, and `user.signingKey` to the temporary `signing-key` file (mode 0600).

#### jj

`JJ_CONFIG` preserves any explicit user path list. Otherwise, the extension finds the default list with `jj config path --user`. It inserts `jj.toml` before the first directory in that list, or appends it if there is no directory. The normal order is `config.toml`, `jj.toml`, then `conf.d`.

The overlay sets `user` to the bot, `signing.backend = "ssh"`, `signing.key` to the temporary key, `signing.backends.ssh.program = "ssh-keygen"`, and `signing.behavior = "drop"`. It sets `revsets.git-sign-on-push = 'author_email(exact:"<bot address>") & ~signed()'` and adds a `[[--scope]]` with `--when.commands = ["git push"]` that sets `user` to the maintainer. Existing working-copy changes keep their author. The extension does not inspect or change repository or workspace config.

#### Refresh, cleanup, and resume

- Refresh starts five minutes before expiry. On failure, the extension warns via `ctx.ui.notify`, keeps the current token, and retries in one minute.
- If activation fails or the token expires, the extension restores the pre-activation environment, removes the temporary directory, and notifies once with a sanitized error via `ctx.ui.notify`. The session continues with its normal credentials. The TUI and RPC show the error, but print and JSON modes do not. The extension retries activation only at a later session start.
- The extension removes the temporary directory on session shutdown and process exit. After a crash that prevents cleanup, a later activation reclaims directories owned by this user whose process no longer exists.
- Both extensions list their variables in non-secret markers: `SANDPIPER_ONEPASSWORD_EXPORTS` and `SANDPIPER_GITHUB_EXPORTS`. `SANDPIPER_GITHUB_ORIGINALS` records only prior values of `GIT_CONFIG_GLOBAL` and `JJ_CONFIG` that did not come from 1Password. A child Sandpiper removes listed variables and their aliases before mirroring and restores those original path variables. It leaves synthesized paths unset so the child finds its own defaults. Neither the tokens nor their previous values are in the manifest. Other child programs inherit the environment normally.
- The extension saves the resolved `--github-identity` file path, never the keys or token. The flag overrides the saved path in the first session and applies to new sessions. Resume otherwise reads the selected branch's saved path. With no flag, saved path, or `github` settings, the extension does nothing.

### Contract between the extensions

The extensions communicate through `pi.events`, the event bus that Pi shares between all extensions in a runtime. One shared module holds the channel names and payload types. The [prompt contribution protocol](../../../../docs/dev/prompt-contributions.md) in `pi-system-prompt-ext` uses the same pattern.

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
3. The `onepassword` extension registers its handler in its factory. File-backed factories run before inline factories, so a file-backed extension must send requests at `session_start` or later. The `github` extension sends its requests on first activation.
4. A provider that is still loading claims the request, waits for its own startup, and then resolves or rejects the request. A provider whose startup failed claims the request and rejects it. The requester reports a rejected request. The provider does not issue a second error for that request.

Rules for a mask: any extension can emit a mask payload, and the `onepassword` extension adds the value to its masking filter. Without the `onepassword` extension, nothing is masked.

## Configuration

Each extension reads a section of the effective settings. The effective settings merge the global settings of the agent profile with the project settings of the launch directory, when that directory is trusted. Before `main()`, "trusted" means a saved, explicit allow in Pi's trust store.

| Extension     | Settings section | Flag                       | Values                                                                                                                               |
| ------------- | ---------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `onepassword` | `onepassword`    | none                       | `keychainService`, `environmentId`                                                                                                   |
| `github`      | `github`         | `--github-identity <file>` | App ID, bot user ID, app slug, private key reference, committer name and email, signing key reference, installation ID or repository |

The `onepassword` settings must be readable before `main()`, so they cannot come from a flag. A flag value is stored with a session, and code that runs before `main()` does not know which session opens. Bare Sandpiper uses the global settings. A birdup identity can set its own Environment in `.sandpiper/settings.json` in its workdir: birdup starts Sandpiper in that directory, and herdr and OSC 7577 resume a session in its directory. The workdir must be trusted permanently. A herdr resume does not repeat `--approve`, so without permanent trust the project settings do not apply.

The `--github-identity` flag replaces the whole `github` settings section with its JSON file. The session stores the file path, and the flag inventory test in `packages/cli/sandpiper_resources.test.ts` classifies it as persisted. Set `github` on each machine where the agent should use a GitHub identity.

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

### D11. Generated Git config and scoped jj overlay

The generated global Git config keeps the user's dotfiles in place and confines the Git author and signing settings to GitHub repositories. Git needs a file for the remote-URL condition. The installation still limits what the bot can push, so branch protection applies to the bot rather than to a maintainer using SSH. The config neither wraps the SSH binary nor rewrites a remote to a URL that contains the token.

jj uses the same Git transport but has no condition based on remotes. An overlay is simpler than a jj wrapper or rewriting the working copy. Place it before the user's first config directory so work scopes in `conf.d` can win. An upstream `--when.remotes` condition could let jj scope the identity to GitHub repositories too.

### D12. Refresh before agent turns

The maintainer wants changes in the Environment to reach a running session. The SDK has no change feed, so the extension must read the Environment again, and each read is one request against the service account limits. The account allows 1,000 requests a day for all sessions together. A read before an agent turn, at most once every five minutes, costs nothing while a session is idle and at most twelve requests an hour while it is active. A timer was rejected because it costs requests in idle sessions: a five-minute timer in four sessions uses more than the daily limit. Locally mounted `.env` files were rejected by the maintainer: they need the 1Password desktop app, show an approval prompt after 1Password locks, and are not safe for concurrent readers. A refresh only on `/reload` was rejected because the user must remember to do it.

## Trade-offs

- Exported secrets are visible to every child process. In exchange, no consumer needs a wrapper.
- Git commits to GitHub use the maintainer as committer. In jj, sign-on-push sets the maintainer as committer while retaining the bot author and change ID.
- Sandpiper ships a large dependency. In exchange, the token never reaches a child process.

## Risks and unknowns

- SDK version. 1Password removes `environments.getVariables()` on 2027-01-20. Sandpiper uses its replacement, `listSecrets(id, true)`, from `@1password/sdk` 0.6.0. `reveal` must be `true`, or concealed values come back empty.
- Request cost of the SDK. Measured with `op service-account ratelimit` on 2026-12-01 (five samples each): `createClient()` costs nothing until the first call, the first call on a new client costs two requests (authentication and the call), and each later `listSecrets()` or `secrets.resolve()` costs one. A process start with the GitHub identity therefore costs four requests: two for the Environment and one for each GitHub key. A refresh costs one, at most every five minutes while a session is active (D12). The `ratelimit` check costs nothing. Child Sandpiper processes, such as subagents, pay the full start cost, so a day with many subagents can cost more than the refreshes.
- Bundling. Sandpiper ships `@1password/sdk` 0.6.0 as an external, bundled dependency. Its `@1password/sdk-core` contains a WebAssembly file of about 14 MB. The packed CLI test proves that it installs offline.
- Start order. File-backed extensions see the exported variables, because the export happens before `main()`. They cannot request other secrets before the inline provider registers, so they must request at `session_start` or later.
- Dynamic trust veto. Pi runs `project_trust` extension handlers before it reads a saved trust decision. A handler that later vetoes a saved allow cannot stop the export before `main()`. Exact parity needs a Pi hook after Pi's own trust resolution. This limit is accepted.
- jj identity scope. Without a work-specific override, new jj changes in non-GitHub repositories also get the bot author. Conversely, repo, workspace, and later user scopes can override the overlay's values. An existing change keeps its author, so use a new change for bot work.
- Git config scope. Any matching remote enables the identity, even in a repository with remotes on several hosts. The rewrites cover the named URL forms, not SSH aliases, nonstandard URLs, longer user rewrites, or explicit push overrides.
- Key rotation. The `github` cache keeps the keys for the life of the process. A key that changes behind the same reference takes effect after a restart.
- MCP servers and refresh. Pi starts each stdio MCP server with a copy of `process.env` (`StdioTransport` merges `process.env` with the server's `env`), and `${NAME}` values in `mcp.json` resolve when the server connects. A server that is already running keeps the values it started with, so an Environment change reaches it only after `/mcp reconnect <server>`. Servers that connect at startup get the startup export. Pi has no extension API to reconnect a server from the `onepassword` extension.
- Masking gaps. The live output of a running command in the TUI is not masked. Only the final tool result is masked. Output of `!` commands that the user types is not covered by `tool_result`.
- Sign-on-push range. The overlay signs only bot commits. If an agent pushes a range that also contains unsigned commits of the maintainer, those commits go up unsigned.
- Credential helpers. The generated Git config resets earlier helpers for GitHub HTTPS, but Git settings that load later can still override it. This config is not a security boundary.
- Credential notice timing. If another extension queues a steer during `before_agent_start` as the GitHub token expires, the correction can reach the model one request late. Git and gh already use the normal credentials, and Sandpiper reports the expiry to the user. This limit is accepted.
- Temporary signing key. A kill that prevents cleanup leaves the key in the private directory until a later activation can reclaim it. A process running as the same user can read it.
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
