# Web search in Sandpiper

Sandpiper bundles the [pi-web](https://git.dougstephen.dev/sandpiper/pi-web) `web_search` tool. It returns titles, URLs, and snippets. The agent can load the tool with `tool_search`.

## Brave credentials

Sandpiper uses Brave when it resolves a key. `BRAVE_API_KEY` takes precedence over `web-search.braveApiKey` in `settings.json`. If Pi trusts the project, a `web-search` section in `.sandpiper/settings.json` takes precedence over the agent's section. The agent's settings, normally under `~/.sandpiper/agent/`, do not require project trust.

The settings value accepts a literal key, an environment variable reference such as `"${MY_BRAVE_KEY}"`, or a shell command starting with `!`. If no key resolves, the tool uses Parallel's public search service. You do not need a separate MCP server configuration.

Standalone pi-web does not read project settings for credentials. See `docs/web-search.md` in [pi-web](https://git.dougstephen.dev/sandpiper/pi-web) for parameters, limits, and standalone configuration.
