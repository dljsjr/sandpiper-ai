# Unattended agent identity: product requirements

Status: draft, 2026-11-29. Task: AGENT-343. Design: [sdd.md](sdd.md).

## Problem

Sandpiper agents on the maintainer's laptop stop and wait when the maintainer is away from the laptop. The cause is 1Password. Three paths ask for an approval in the 1Password desktop app:

- Provider API keys. `models.json` and `settings.json` read the keys with `!op read op://Personal/...`.
- Git transport. Pushes and fetches use SSH through the 1Password SSH agent.
- Commit signing. Git and jj sign with `op-ssh-sign`.

An approval prompt on the laptop cannot be answered from a phone. The agent stops until the maintainer returns.

A second problem is identity. Agents act on GitHub as the maintainer. `gh` uses the maintainer's classic OAuth token, with the `repo` and `delete_repo` scopes, from `~/.config/gh/hosts.yml`. Commits carry the maintainer as author. Work that an agent did cannot be told apart from work that the maintainer did.

## Users

- The maintainer, who runs several Sandpiper sessions at the same time and supervises them from a phone.
- Persistent identities that birdup launches, for example Piper and Roux. Each identity is a separate agent persona with its own workspace.
- Bare Sandpiper sessions, which have no birdup identity.

## Goals

1. An agent never waits for a 1Password approval. This applies at session start, during the session, and on resume.
2. Secrets stay in 1Password. The only secret stored on the laptop is the token of a 1Password service account. A service account is a 1Password identity for automation, with a token instead of a person.
3. Child processes get secrets without wrappers. A child process is any program that Sandpiper starts, for example a shell command, `git`, `gh`, `jj`, or Claude Code. These programs read ordinary environment variables and need no knowledge of Sandpiper or 1Password.
4. Each agent identity acts on GitHub as its own bot. Pushes, pull requests, and comments come from a GitHub App for that identity. A GitHub App is an integration with its own `[bot]` account and short-lived tokens.
5. Commits show the identity's bot as author and the maintainer as committer, and GitHub marks them Verified. The maintainer is not the author of agent commits.
6. birdup can configure each identity with flags or with separate configuration files. A session that resumes with `sandpiper --session <id>` gets the same identity and the same secrets without the flags.
7. A secret value does not appear in the transcript by accident. If a tool prints a secret, the model receives a masked value.

## Non-goals

- Protection against a hostile agent. An agent runs as the maintainer's operating system user. It can read the Keychain, the environment, and files that the maintainer can read. The protection comes from narrow access: a read-only 1Password scope, GitHub App permissions on selected repositories, short-lived tokens, and keys that the maintainer can revoke.
- Changes to the maintainer's own shell. The maintainer's own `op`, `gh`, `git`, and SSH keep using the 1Password desktop app and the maintainer's identity.
- Commits that GitHub creates through its API. This approach changes commit hashes and jj change IDs, so it is out of scope.
- One GitHub machine user for each identity. GitHub's terms allow one machine account for each person, so it does not scale to several identities.
- Programs that run outside a Sandpiper session, for example cron jobs.

## Success criteria

1. With the 1Password desktop app locked, a birdup identity starts, uses its provider keys, runs `gh pr create`, and pushes with `jj git push`. No approval prompt appears.
2. On GitHub, the pushed commit shows "`<identity>[bot]` authored and `<maintainer>` committed", with a Verified badge. The pull request author is the identity's bot.
3. Two identities that run at the same time in different repositories act as different bots.
4. A session that resumes through herdr or through the terminal resume command (OSC 7577) keeps its identity and its secrets.
5. A shell command that prints the environment shows masked values to the model.
6. One day of normal use stays under the daily request limit of the 1Password plan.
