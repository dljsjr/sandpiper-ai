# Set up a GitHub identity for an agent

Use one GitHub App for each Sandpiper identity that needs to push code or open pull requests. An App gives the agent its own bot account and a short-lived access token. The token is available to `gh`, Git, and other programs that start from the session. Put `gh`, jj 0.47.1 or later, and `ssh-keygen` on your `PATH`.

Before starting Sandpiper, unset `JJ_USER`, `JJ_EMAIL`, `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL`. If any of these variables is set, it takes precedence over the config files, so Sandpiper does not activate the identity.

## Create and install the App

1. In GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Give the App a name that identifies the agent. Turn off **Active** under **Webhook**.
3. Under **Repository permissions**, set **Contents**, **Pull requests**, and **Issues** to **Read and write**. Leave **Metadata** at **Read-only**. If agents must change files in `.github/workflows/`, also set **Workflows** to **Read and write**. Workflow files can read the repository's Actions secrets, so give this permission only when you need it.
4. Create the App. Note the **App ID** and the App slug, the last part of its GitHub App page URL.
5. Install the App on the account or organization that owns the repository. Give the installation access only to the repositories the agent needs.
6. Generate a private key from the App settings. Store it in your secret provider or in a private file outside the repository.

Find the numeric ID of the bot account with `gh`. Replace `my-agent` with the App slug:

```fish
set -l app_slug my-agent
gh api "users/$app_slug%5Bbot%5D" --jq .id
```

## Create a signing key

Create an SSH key for this identity. Leave the passphrase empty so that signing does not stop for input:

```fish
set -l signing_dir (mktemp -d)
ssh-keygen -t ed25519 -N '' -f "$signing_dir/agent-signing"
```

On the maintainer's GitHub account, open **Settings → SSH and GPG keys → New SSH key**. Set **Key type** to **Signing Key**. Paste the contents of `agent-signing.pub`.

Store `agent-signing`, the private key, in your secret provider or in a private file outside the repository. If you store it in a provider, remove the local copy after you make sure that the provider can read it. Do not reuse this key for SSH login or for other agents.

## Configure Sandpiper

Save an identity JSON file. Use the App ID, bot user ID, App slug, and an email address that GitHub recognizes on the maintainer's account:

```json
{
  "appId": 123456,
  "botUserId": 234567,
  "appSlug": "my-agent",
  "privateKeyRef": "op://Agent Keys/My Agent/app-private-key",
  "committerName": "Maintainer Name",
  "committerEmail": "maintainer@example.com",
  "signingKeyRef": "op://Agent Keys/My Agent/ssh-signing-key",
  "repository": "example-org/example-repo"
}
```

The two key fields contain references, not the keys themselves. Sandpiper can use `op://` references when its 1Password provider is configured. If no provider claims a reference, it can read `$NAME` from the environment or `file:/absolute/path` from disk. Use absolute paths so that the file works from any working directory.

- `repository` uses the form `owner/repository`. Sandpiper finds that repository's installation and requests a token scoped to it.
- `installationId` sets the installation directly. To find it, open the installation settings and read the ID at the end of the URL. If you omit `repository`, the token can access all repositories in that installation. If you set both fields, use the same installation and repository owner.
- `apiBaseUrl` defaults to `https://api.github.com`. It changes the address for the App token exchange, not the Git remote. Only a local loopback address can use `http:`.

Run Sandpiper with the identity file:

```fish
sandpiper --github-identity /path/to/identity.json
```

The flag replaces the entire `github` section of settings. Sandpiper saves the file path in the session and reads the file again when you resume. Keep the file at that path. To use a default identity without a flag, put the same fields under `github` in your Sandpiper `settings.json`.

If Sandpiper cannot activate an identity, the session continues. Git, `gh`, and jj use their normal configuration and credentials. Sandpiper reports the failure once in interactive mode or as a notification to the RPC client. In print mode (`-p`) and JSON mode (`--mode json`), it reports the failure on stderr. Sandpiper tries again when you switch sessions or run `/reload`.

If you start a new process with `--offline`, it cannot request the token it needs to activate an identity. If a token refresh fails, Sandpiper warns you, keeps the current token, and tries again after one minute. If the token expires before renewal, Sandpiper reports the expiry and restores your normal configuration and credentials.

## What GitHub shows

GitHub attributes pull requests, comments, and pushes to the App's bot. Commits have the bot as author and the maintainer as committer. GitHub can mark the commit **Verified** when the maintainer registers the signing key and uses a matching email address.

A squash merge creates a new commit. To check the original author, committer, and signature, look at the original commits on the pull request, not the squash commit.

## Use Git or jj in the session

Sandpiper keeps your config files unchanged. It gives Git a temporary global config that includes your existing settings and rewrites `git@github.com:owner/repo` and `ssh://git@github.com/owner/repo` to HTTPS. These standard GitHub URLs use HTTPS for fetch and push even if your config has a catch-all rewrite to SSH. For `github.com` over HTTPS, Git uses `gh auth git-credential` with the current `GH_TOKEN`. The App still needs access to the repository. Remotes on other hosts, such as GitLab, keep their normal transport and credentials.

Plain Git uses the bot author, maintainer committer, and SSH signing key only in repositories with a `github.com` remote in one of those forms or HTTPS. Git signs at commit time. An SSH alias is not a `github.com` remote for these rules.

jj uses the bot identity for new changes throughout the session, even in non-GitHub repositories. To keep a separate work identity, put its repository-specific settings in a later config directory such as `~/.config/jj/conf.d`. Sandpiper does not change the author of an existing working-copy change. Start a new change with `jj new` if you need the bot as its author. `jj git push` signs the bot's unsigned commits and sets the maintainer as their committer.

The temporary configs and signing key live in a private directory. Sandpiper deletes it when the identity stops or the session shuts down. If the process is killed before cleanup, a later activation removes the directory after it sees that the owning process is gone. Sandpiper never writes the installation token to these files.

A child Sandpiper process removes the parent's token variables and restores the original Git and jj config variables, if set. It reads its own identity settings before activating an identity.
