# Catalyst

One Cloudflare Worker named `catalyst`. The React shell is Workers Static Assets from the same Worker. Hono answers `/api`, `/v1`, `/u`, and `/health`.

Setup, the local cron, and deploy: [docs/DEPLOY.md](docs/DEPLOY.md). Cloudflare Workers Builds deploys every push to `main`; never deploy production by hand. Accounts, sessions, products and write keys: [docs/ACCOUNTS.md](docs/ACCOUNTS.md). `/v1/track`, `/v1/identify`, the events consumer and the Events screen: [docs/EVENTS.md](docs/EVENTS.md). Channel kinds: [docs/CHANNELS.md](docs/CHANNELS.md). Rules, conditions, templates, deliveries, the sends consumer and the Activity screen: [docs/RULES.md](docs/RULES.md).

Functions in `src/worker/pipeline/` take `now` (UTC milliseconds) from the caller. They do not read the clock.

Limits live in `src/worker/limits.ts`. Resource names live in `wrangler.jsonc`. Do not import StoryOwl, Dash, or `kwiktwik/thecurious`.
