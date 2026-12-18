# Web fetch in Sandpiper

Sandpiper bundles the [pi-web](https://git.dougstephen.dev/sandpiper/pi-web) `web_fetch` tool. It fetches a page and returns Markdown. The agent can load the tool with `tool_search`.

Sandpiper also bundles the Lightpanda and Obscura renderer factories. Each registers only when its browser is on `PATH`. Install the browser separately if you need to fetch a page that requires JavaScript.

See `docs/web-fetch.md` in [pi-web](https://git.dougstephen.dev/sandpiper/pi-web) for URL fragments, section filters, result limits, and renderer selection. For standalone use, follow the pi-web README. Do not install it again in Sandpiper.
