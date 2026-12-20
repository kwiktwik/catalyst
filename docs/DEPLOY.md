# Deploy Catalyst

One Cloudflare account on the Workers Paid plan, then the commands below, in this order. After the Wrangler login exists, nothing in this document uses the Cloudflare dashboard.

## 1. Credentials

Production commands use the Wrangler login, the same way as the other workers. `pnpm cf:bootstrap`, `pnpm db:migrate:remote`, `pnpm run deploy`, and `pnpm run rollback` drop `CLOUDFLARE_API_TOKEN` unless `GITHUB_ACTIONS` is set (`wranglerEnv` in `scripts/cf.mjs`; `scripts/cf.test.mjs` covers it). On the jugnu server that variable is the preprod token, which can edit only `thecurio-preprod`. Dropping it lets Wrangler use the login for hello.kwiktwik@gmail.com.

A person on a new machine runs `pnpm exec wrangler login` once. Do not export the preprod token.

GitHub Actions has no login. The deploy job keeps `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the repository secrets. That token needs:

- Account, Workers Scripts: Edit
- Account, D1: Edit
- Account, Queues: Edit
- Account, Account Settings: Read

The scripts fill `CLOUDFLARE_ACCOUNT_ID` from `wrangler.jsonc` when the variable is empty. They read the Worker name, the D1 name, and the queue names from `wrangler.jsonc`.

## 2. A new machine, local

```sh
git clone git@github.com:kwiktwik/catalyst.git && cd catalyst
pnpm install
cp .dev.vars.example .dev.vars
pnpm db:migrate:local
pnpm dev
```

`.dev.vars.example` holds a local `ENCRYPTION_KEY` (32 bytes, base64). It is not the production key. Local state is in `.wrangler/state`.

Open the printed URL. The app opens on the Log in screen; Sign up makes a local account. `GET /health` answers `200` with `"d1": true`.

Cron does not fire by itself locally. Fire the minute cron once:

```sh
curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"
curl http://localhost:5173/health
```

The health body then has a cron age and both queue ping ages, in seconds. The nightly cron `0 3 * * *` does nothing yet.

## 3. An empty account, production

```sh
pnpm cf:bootstrap
pnpm db:migrate:remote
pnpm run deploy
curl https://<host>/health
```

`pnpm cf:bootstrap` creates the D1 database and the three queues when they are missing, writes `database_id` into `wrangler.jsonc`, and makes sure the Worker has `ENCRYPTION_KEY` (32 random bytes, base64). It generates a key only when there is none. If the Worker has never been deployed, Wrangler cannot store the secret yet: the key is written to `.bootstrap/secrets.json` (gitignored) and `pnpm run deploy` sends it with the first deploy, then deletes that file.

Run bootstrap again. It changes nothing, prints `Nothing to change.`, and exits 0.

**Keep a copy of `ENCRYPTION_KEY` in the team's password manager.** The script prints it once and does not rotate it. Losing it makes every stored channel credential unreadable.

`pnpm run deploy` is `vite build`, then `wrangler deploy`. When `PUBLIC_URL` in `wrangler.jsonc` is empty, the script sets it to the `workers.dev` host from the deploy output and deploys once more. Commit that `PUBLIC_URL` so later deploys keep it.

The production `/health` body is `{ ok, sha, d1, cron_age_seconds, queue_events_age_seconds, queue_sends_age_seconds }`. `sha` is the git commit that was built. An age is `null` until the first write, then the whole number of seconds since that write. From two minutes after deploy, the cron age and both queue ages stay under 120 seconds. D1 not answering is `503` with `ok` and `d1` false.

## 4. GitHub Actions

A pull request runs `pnpm check` (type checks, Biome, and the script tests `node --test scripts/*.test.mjs`), `pnpm build`, `pnpm test` (Vitest inside workerd, with a local D1 and local queues), and `pnpm test:e2e` (Playwright against `pnpm dev` on port 5173, plus a second dev server on port 5174 with `ALLOW_SIGNUP` set to `"false"` and in-memory state, from `test/e2e/signup-closed.vite.config.ts`). Each Playwright test sends its own `cf-connecting-ip`, so `AUTH_LIMITER` does not stop the suite. A push to `main` runs `pnpm db:migrate:remote` and `pnpm run deploy`. Both jobs need Node 22 and pnpm. The deploy job needs the two secrets from section 1. The production `ENCRYPTION_KEY` is not a GitHub secret: bootstrap stores it on the Worker (or the first deploy sends the file from section 3) before the first push to `main`.

## 5. Roll back

```sh
pnpm run rollback
```

That restores the previous Worker version, with the same login as deploy. Pass a version id to pick another one (`pnpm run rollback <version-id>`). It does not roll back a D1 migration. Write a forward migration instead of editing one that has already been applied.

Do not run `pnpm exec wrangler rollback` on jugnu: it keeps the preprod token.
