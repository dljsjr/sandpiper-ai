# Use 1Password secrets in Sandpiper

Sandpiper can load model and tool keys from 1Password on macOS without asking you to approve each request. A 1Password Environment is a set of named values. A service account gives Sandpiper permission to read those values without the 1Password desktop app.

## Set up access

1. Turn on the Environments policy for your account if it is off.
2. [Create an Environment](https://developer.1password.com/docs/environments/#create-an-environment) in **Developer** > **View Environments**. Add the keys that you want Sandpiper to use.
3. Select **Manage environment** > **Copy environment ID** for use in the Sandpiper configuration.
4. [Create a service account](https://developer.1password.com/docs/service-accounts/get-started/) on 1Password.com. Give it read access to the Environment and, if you use a [GitHub identity](github-identity.md), the vault that holds its keys. You cannot add access after creation. Use the web wizard, because `op service-account create` cannot grant access to an Environment.
5. Run `security default-keychain`. Make sure that it prints the path to your login Keychain, normally `~/Library/Keychains/login.keychain-db`. If another Keychain is the default, select the login Keychain as the default in Keychain Access before continuing.
6. Run these commands in fish. Paste the service account token at the prompt. If there is already an item named `sandpiper-1password`, choose a different value for `-s`.

   ```fish
   read -s -P 'Service account token: ' token
   printf 'add-generic-password -U -a %s -s sandpiper-1password -w %s\n' $USER $token | security -i
   set -e token
   ```

   Do not use the password prompt of `security add-generic-password -w`. macOS cuts what you type there to 128 characters, and a service account token is longer. Do not put the token on the command line either, because other processes can read command lines. `printf` is a fish builtin, so the token goes to `security` through a pipe.

   Sandpiper reads the token from the login Keychain. It does not put the token in the environment. If the login Keychain is locked, unlock it before starting Sandpiper.

## Configure Sandpiper

Add a `onepassword` section to the global `settings.json` in your agent directory. The default path is `~/.sandpiper/agent/settings.json`.

```json
{
  "onepassword": {
    "keychainService": "sandpiper-1password",
    "environmentId": "your-environment-id"
  }
}
```

| Key               | Value                                                         |
| ----------------- | ------------------------------------------------------------- |
| `keychainService` | The `-s` value from `security add-generic-password`.          |
| `environmentId`   | The ID from **Manage environment** > **Copy environment ID**. |

To use a different Environment for a birdup identity, add the section to `.sandpiper/settings.json` in its working directory. Sandpiper reads the project section before Pi starts, and only if Pi has a saved trust decision that allows the directory. A one-time `--approve` and the `defaultProjectTrust` setting are not enough. If Pi asks you to trust the directory on startup, save the decision and restart Sandpiper.

Sandpiper picks the Environment from the directory and agent profile that it starts in. When you resume from a shell, launch Sandpiper from the same directory. To switch Environments, start a new Sandpiper process.

Sandpiper skips 1Password when the section is absent or when you use `--offline`, `--help`, or `--version`.

While you work, Sandpiper checks the Environment again before a turn starts, at most once every five minutes. When you add, change, or remove a variable in 1Password, the running session applies the change at the next check. Pi's next model request and commands that start after that use the new values. Commands that are already running keep the values they started with. MCP servers are running programs too: after a change, run `/mcp reconnect <server>` for a server that needs the new value. If a check fails, Sandpiper shows a warning and keeps the current values.

If Sandpiper cannot authenticate or load the Environment, it tries once more. If that fails too, it reports the error when the session starts and continues without the Environment values. Until you restart, `op://` references fail with the same error.

Interactive and RPC sessions receive notices. Print and JSON sessions receive the notices on stderr.

## Use the exported variables

Sandpiper exports each Environment value to the process under its original name. These values replace any existing variables with the same names. Child processes such as `git` and `gh` inherit them. A new Sandpiper process discards the parent's exports and loads its own configuration. Your own shell remains unchanged.

To use a variable as a key, put `$NAME` in `models.json` or in a configuration field that supports environment variables. For example, if the Environment contains `MODEL_API_KEY`, set the provider's key in `models.json`:

```json
"apiKey": "$MODEL_API_KEY"
```

For Brave web search, add `BRAVE_API_KEY` to the Environment. Sandpiper reads that variable directly. The `braveApiKey` field in `settings.json` also supports a value such as `$SEARCH_API_KEY`.

## Masking limits

Sandpiper replaces exact matches in the text of final tool results with `[masked:NAME]`. It does not mask values shorter than eight characters. It does not match encoded or split values. Masking does not cover images, tool metadata, live output from a running tool, or commands that you run through `!` in the editor.

Use a service account with no more access than the session needs. A program that Sandpiper starts can read the exported variables, and another extension can request secrets from the service account.

## 1Password request limits

Sandpiper loads the Environment at startup, and checks it again at most once every five minutes while a session is active. The startup load costs two requests, each check costs one, and each `op://` reference that another feature resolves, such as a GitHub identity key, costs one. A provider that uses `$NAME` does not make a 1Password request for every model call. A `!op read ...` command in `models.json` runs on every model call and can use up the request limit quickly.

The daily limit is 1,000 requests for Individual and Families and 5,000 for Teams. Service accounts in the same 1Password account share that limit. Each token also has a limit of 1,000 reads per hour. See the [1Password rate limits](https://developer.1password.com/docs/service-accounts/rate-limits/) for details.
