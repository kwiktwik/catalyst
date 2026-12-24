# Catalyst

Catalyst is open source. Anyone should be able to run it on their own Cloudflare account. Build every feature generically: put an interface in the core, then make each company or service a plug-in adapter behind it, chosen by a var (the login providers in `src/worker/auth/providers/` and `LOGIN_PROVIDERS` are the model). KwikTwik-specific code (common auth, `kwiktwik.com` hosts, our account ids) lives only in its own adapter file or in `wrangler.jsonc`. Core code never depends on it. Never hard-code a host, brand, or secret outside them, and write docs so an outsider can set up their own adapter.

One Cloudflare Worker named `catalyst`. The React shell is Workers Static Assets from the same Worker. Hono answers `/api`, `/v1`, `/mcp`, `/u`, `/.well-known`, `/llms.txt`, and `/health`; each is in `run_worker_first` in `wrangler.jsonc`.

Setup, the local cron, and deploy: [docs/DEPLOY.md](docs/DEPLOY.md). Cloudflare Workers Builds deploys every push to `main`; never deploy production by hand. Accounts, login providers, sessions, products and write keys: [docs/ACCOUNTS.md](docs/ACCOUNTS.md). `/v1/track`, `/v1/identify`, the events consumer and the Events screen: [docs/EVENTS.md](docs/EVENTS.md). Home, the setup steps, "Needs attention" and the sample event: [docs/HOME.md](docs/HOME.md). Channel kinds: [docs/CHANNELS.md](docs/CHANNELS.md). Rules, conditions, templates, deliveries, the sends consumer and the Messages screen: [docs/RULES.md](docs/RULES.md). Why a message did or did not go out, in words, and what an event did: `src/worker/explain.ts`. Unsubscribe links, `/u` and the check before a send: [docs/UNSUBSCRIBE.md](docs/UNSUBSCRIBE.md). The nightly prune, and deleting a user or a product: [docs/RETENTION.md](docs/RETENTION.md). Agent keys, the MCP server at `/mcp`, its tools, what it hides, and the "Copy for agent" block: [docs/MCP.md](docs/MCP.md). The menu, addresses, colours and the shared parts every screen uses: [docs/SCREENS.md](docs/SCREENS.md); read it before you change a screen.

Reads live in `src/worker/services/`. `/api` and `/mcp` call the same function, which takes `(env, productId, …)` and throws a `Refusal`, so limits and error sentences cannot drift apart. A new table has no foreign key to an existing one.

Functions in `src/worker/pipeline/` take `now` (UTC milliseconds) from the caller. They do not read the clock.

Limits live in `src/worker/limits.ts`. Resource names live in `wrangler.jsonc`. Do not import StoryOwl, Dash, or `kwiktwik/thecurious`.
