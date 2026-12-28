# Deploy Catalyst

One Cloudflare account on the Workers Paid plan, then the commands below, in this order. The dashboard is used once, to connect the Workers Builds trigger (section 4).

## 1. Credentials

Every push to `main` deploys through Cloudflare Workers Builds, the same way as gifting and the thecurious Workers (section 4). No Cloudflare token lives in GitHub or on a laptop for that.

Commands run by hand (`pnpm cf:bootstrap`, `pnpm db:migrate:remote`, `pnpm run deploy`, `pnpm run rollback`) use the Wrangler login for hello.kwiktwik@gmail.com. They drop `CLOUDFLARE_API_TOKEN` unless `WORKERS_CI` is set (`wranglerEnv` in `scripts/cf.mjs`; `scripts/cf.test.mjs` covers it). On the jugnu server that variable is the preprod token, which can edit only `thecurio-preprod`; dropping it lets Wrangler use the login. Inside Workers Builds, `WORKERS_CI` is set and the build's own token is kept.

A person on a new machine runs `pnpm exec wrangler login` once. Do not export the preprod token. Agents never deploy production by hand: they merge, and Workers Builds deploys.

The Workers Builds token needs:

- Account, Workers Scripts: Edit
- Account, D1: Edit
- Account, Queues: Edit
- Account, Workers KV Storage: Edit (once `wrangler.jsonc` has the binding `OAUTH_KV`, see "Browser sign-in for agents")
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

`.dev.vars.example` holds a local `ENCRYPTION_KEY` (32 bytes, base64). It is not the production key. Its `PUBLIC_URL` makes local unsubscribe links open `http://localhost:5173`. Local state is in `.wrangler/state`.

Open the printed URL. The app opens on the Log in screen; with `LOGIN_PROVIDERS=dev` from `.dev.vars`, typing any email logs in and the first login makes a local account. `GET /health` answers `200` with `"d1": true`.

Cron does not fire by itself locally. Fire the minute cron once:

```sh
curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"
curl http://localhost:5173/health
```

The health body then has a cron age, both queue ping ages and `oldest_overdue_seconds`, in seconds. The every-minute cron also runs `tick` (waits, retries, repair: docs/RULES.md). The nightly cron `0 3 * * *` prunes old rows (docs/RETENTION.md); fire it with `?cron=0+3+*+*+*`.

## 3. An empty account, production

```sh
pnpm cf:bootstrap
pnpm db:migrate:remote
pnpm run deploy
curl https://<host>/health
```

`pnpm cf:bootstrap` creates the D1 database, the three queues and the KV namespace `<worker name>-oauth` when they are missing, writes `database_id` and the namespace's id into `wrangler.jsonc`, and makes sure the Worker has `ENCRYPTION_KEY` (32 random bytes, base64). It generates a key only when there is none. If the Worker has never been deployed, Wrangler cannot store the secret yet: the key is written to `.bootstrap/secrets.json` (gitignored) and `pnpm run deploy` sends it with the first deploy, then deletes that file.

Run bootstrap again. It changes nothing, prints `Nothing to change.`, and exits 0.

**Keep a copy of `ENCRYPTION_KEY` in the team's password manager.** The script prints it once and does not rotate it. Losing it makes every stored channel credential unreadable and breaks the unsubscribe link in every message already sent.

`pnpm run deploy` is `vite build`, then `wrangler deploy`. When `PUBLIC_URL` in `wrangler.jsonc` is empty, the script sets it to the `workers.dev` host from the deploy output and deploys once more. Commit that `PUBLIC_URL` so later deploys keep it. This deployment serves `catalyst.kwiktwik.com` (the custom-domain `routes` entry in `wrangler.jsonc`), and `PUBLIC_URL` is that host. Your own deployment can drop the `routes` entry or use its own domain, and set `PUBLIC_URL` to match. The `kwiktwik` login provider needs the `thecurio-auth` Worker to have the `CatalystAuth` entrypoint, deployed before Catalyst. Another deployment drops the `services` entry and picks its own `LOGIN_PROVIDERS`.

The production `/health` body is `{ ok, sha, d1, cron_age_seconds, queue_events_age_seconds, queue_sends_age_seconds, oldest_overdue_seconds, oldest_overdue_run_seconds, prune_age_seconds }`. `sha` is the git commit that was built. An age is `null` until the first write, then the whole number of seconds since that write. From two minutes after deploy, the cron age and both queue ages stay under 120 seconds. `oldest_overdue_seconds` is the age of the oldest `scheduled` delivery whose `due_at` has passed, `0` when there is none: under a minute while the cron runs, growing when it stops (docs/RULES.md). `oldest_overdue_run_seconds` is the same for people waiting in flows, `0` while flows are off (docs/FLOWS.md). `prune_age_seconds` is `null` until the first 03:00 UTC, then stays under a day. D1 not answering is `503` with `ok` and `d1` false.

### How long data is kept

Two vars in `wrangler.jsonc` say how many days the nightly prune leaves rows in D1:

| Var                       | Default | What is removed after that many days             |
| ------------------------- | ------- | ------------------------------------------------ |
| `EVENT_RETENTION_DAYS`    | `"90"`  | Events, unless a message still waiting needs one |
| `DELIVERY_RETENTION_DAYS` | `"180"` | Messages that were sent, skipped or failed       |

A missing or non-numeric value means the default; a value under 31 counts as 31. They are the most any product keeps: change `wrangler.jsonc` and deploy. A product may keep its own for fewer days, on **Settings**. A lower value deletes the older rows for good the next night. Details: docs/RETENTION.md.

### Browser sign-in for agents

Agents can sign in with the browser once the Worker has the KV binding `OAUTH_KV` (docs/MCP.md). Without it Catalyst runs the same and agents use keys only. To turn it on for a Catalyst that is already deployed:

1. Give the Workers Builds token "Workers KV Storage: Edit" (section 1). Without it the deploy of step 3 fails, and the version before it stays live.
2. Run `pnpm cf:bootstrap`. It creates the KV namespace and writes this into `wrangler.jsonc`:

   ```jsonc
   "kv_namespaces": [
     { "binding": "OAUTH_KV", "id": "…" }
   ],
   ```

3. Commit and merge that change. After the deploy, `https://<host>/.well-known/oauth-authorization-server` answers `200`, and the Agents screen gives commands without a key.

`PUBLIC_URL` has to be the address people open: sign-in works there only. To turn it off, take the entry out and deploy. Agents that signed in are then refused, and keys go on.

### Parts with an off switch

`PREVIEW_FEATURES` in `wrangler.jsonc` names the parts that are on, comma separated. The routes of a part that is off answer `404`, as if they were not there, no screen links to it, and its background work does not run. It hides a part that is not finished, and it stops a live one without a rollback. To switch one locally, put the var in `.dev.vars`:

| Name                 | What it turns on                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `flows`              | Flows: the API, the list, the builder and the runs (docs/FLOWS.md). It is in `wrangler.jsonc`                                            |
| `transactional`      | Marking a message transactional, and unsubscribes that leave those (docs/UNSUBSCRIBE.md, "Kind of message"). Not in `wrangler.jsonc` yet |
| `flow_key`           | One run per order: a flow may name a property as its key (docs/FLOWS.md). Not in `wrangler.jsonc` yet                                    |
| `message_conditions` | Conditions about a message of the flow, and about where a person can be reached (docs/FLOWS.md). Not in `wrangler.jsonc` yet             |
| `channel_pace`       | Setting a pace on a channel (docs/CHANNELS.md, "Pace"). Not in `wrangler.jsonc` yet                                                      |

**To stop every flow at once**, take `flows` out, leaving `"PREVIEW_FEATURES": ""`, and merge that change:

- Rules go on as before. The menu has Rules instead of Flows, and `/flows` leads there.
- Nobody enters a flow, also not later for an event that arrived meanwhile. The people inside stay where they are.
- Flow messages that are not out yet are held: not sent, not skipped, and not overdue in `/health`.
- Put `flows` back, and everything held goes on. What is more than 24 hours late by then is skipped as `held_too_long`.

Prefer this to a rollback: an older Worker loses the messages it finds due. To stop one flow, turn it off in its builder.

**To switch `transactional` on**, add it: `"PREVIEW_FEATURES": "flows,transactional"`. Do it one release after the Worker that knows it, so that a rollback of the switch never meets a Worker that does not. Taken out again, messages already marked stay marked and go out without an unsubscribe link, but every unsubscribe stops them. Do not roll back to a Worker from before it while a message is marked: that one sends it as marketing, with a link and a footer.

**To switch `message_conditions` or `flow_key` on**, add its name in the same way, one release after the Worker that knows it. Each stands alone. Taken out again, nobody can add such a condition or a key, and flows that have one keep it and go on. Do not roll back to a Worker from before them while a live flow has one: that one cannot read the condition, and without the key an event of one order ends the runs of all.

**To switch `channel_pace` on**, add its name in the same way, one release after the Worker that knows it. Taken out again, nobody can set a pace, a stored one still holds, and it can still be taken away. An older Worker sends without a pace and leaves what waits in a line alone: before a rollback to one, take the paces away and let the lines empty.

## 4. Deploys: Workers Builds and GitHub Actions

Cloudflare Workers Builds deploys every push to `main`. The trigger on the `catalyst` Worker (Settings, Build) is:

| Setting        | Value                 |
| -------------- | --------------------- |
| Git repository | `kwiktwik/catalyst`   |
| Branch         | `main`                |
| Build command  | `pnpm run build`      |
| Deploy command | `pnpm run deploy:ci`  |
| Root directory | `/`                   |
| Build variable | `NODE_VERSION` = `26` |

`pnpm run deploy:ci` applies the pending D1 migrations (`pnpm db:migrate:remote`) and then runs `wrangler deploy` on what the build command produced, without building again. A failed migration stops the deploy. The `/health` `sha` comes from `WORKERS_CI_COMMIT_SHA`. A build runs only after section 3 has been done once: the production `ENCRYPTION_KEY` is a Worker secret, not a build variable.

GitHub Actions only checks, as jobs side by side: `unit`, and `e2e` in parts (`E2E_PROJECTS` in `playwright.config.ts` starts only a part's own dev servers; a new Playwright project goes into one part in `.github/workflows/ci.yml`). A pull request runs `pnpm check` (type checks, Biome, and the script tests `node --test scripts/*.test.mjs`), `pnpm build`, `pnpm test` (Vitest inside workerd, with a local D1 and local queues), and `pnpm test:e2e` (Playwright against `pnpm dev` on port 5173, plus a second dev server on port 5174 with `ALLOW_SIGNUP` set to `"false"` and in-memory state, from `test/e2e/signup-closed.vite.config.ts`, and a third on port 5175 for `channels.spec.ts`, `rules.spec.ts`, `messages.spec.ts`, `rule-wait.spec.ts`, `messages-wait.spec.ts`, `unsubscribe.spec.ts`, `templates.spec.ts`, `settings.spec.ts`, `screens.spec.ts`, `why.spec.ts`, `rule-pages.spec.ts`, `home.spec.ts`, `flows.spec.ts`, `flow-why.spec.ts`, `pause.spec.ts` and `live-lists.spec.ts`, from `test/e2e/channels.vite.config.ts`: its Worker entry `test/e2e/channels-worker.ts` adds the fake channel kind and routes `https://r-<port>.catalyst.test` to a receiver the spec starts, and its D1 state is `.wrangler/e2e-channels`, where `messages.spec.ts` also writes seeded deliveries with `wrangler d1 execute --persist-to`, and a fourth on port 5176 for `flows-off.spec.ts`, from `test/e2e/flows-off.vite.config.ts`: the same Worker entry with `PREVIEW_FEATURES` empty, and its D1 state in `.wrangler/e2e-flows-off`, and a fifth on port 5177 for `sign-in.spec.ts`, `transactional.spec.ts`, `flow-choices.spec.ts` and `pace.spec.ts`, from `test/e2e/sign-in.vite.config.ts`: with a local `OAUTH_KV` and every part of `PREVIEW_FEATURES` on, and its state in `.wrangler/e2e-sign-in`), on Node 26 and pnpm. Each Playwright test sends its own `cf-connecting-ip`, so `AUTH_LIMITER` does not stop the suite. The Vitest channel tests register the fake kind `test/fixtures/fake-channel.ts` from `test/register-fake-channel.ts` and stub `fetch` with the receiver in `test/receiver.ts`. The Vitest event intake tests swap the `EVENTS` producer for a recording queue (`test/ingest.ts`) and hand its messages to the Worker's own `queue` handler, so they count what was queued and never wait on the local queue; the rule and send tests do the same with `SENDS` too (`test/rules.ts`), so a test drains both queues in order; the Playwright event specs go through the real local queue. The wait, retry and repair tests move time only through the `now` they pass to `tick` and `dispatch` (`test/waits.ts`) and never sleep; `repair.test.ts` and `send-crash-sent.test.ts` also register the idempotent fake kind `test/fixtures/fake-idempotent-channel.ts`. The Vitest project `flows-live` runs the queue and send-once suites a second time with a live flow on the same events (`LIVE_FLOWS` in `vitest.config.ts`), and `signed-in` runs the agent suites a second time with agents that signed in with the browser (`AGENTS_SIGN_IN`), next to `sign-in.test.ts`. It has no Cloudflare secrets.

A browser keeps the built scripts and styles for a year (`public/_headers`): their names carry a hash, so a new version is a new address. The page itself is asked for again on every visit, so a deploy shows on the next load. `/assets/*` goes through the Worker (`src/worker/assets.ts`) because Cloudflare answers a missing file with the page and `200`, and puts the year on that too. The Worker answers `404` with `no-store` instead. An old tab that asks for a file a deploy removed gets that `404`; reloading the tab helps.

Merged is live once the Workers Builds build of the merge commit has passed and `/health` reports that `sha`.

## 5. Roll back

```sh
pnpm run rollback
```

That restores the previous Worker version, with the same login as deploy. Pass a version id to pick another one (`pnpm run rollback <version-id>`). It does not roll back a D1 migration. Write a forward migration instead of editing one that has already been applied.

Do not run `pnpm exec wrangler rollback` on jugnu: it keeps the preprod token.
