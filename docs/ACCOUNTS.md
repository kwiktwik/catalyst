# Accounts, products and write keys

A person logs in through a login provider, creates products, and creates write keys for each product. A customer's server sends a write key on every `/v1` call; the key decides the product.

## Where the code is

| Part                                                                  | File                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Tables `accounts`, `identities`, `sessions`, `products`, `write_keys` | `src/worker/db/schema.ts`, `migrations/`                                                         |
| `/api/auth` routes and `AUTH_LIMITER`                                 | `src/worker/auth/routes.ts`                                                                      |
| Login providers                                                       | `src/worker/auth/providers/`                                                                     |
| Session cookie and the session check                                  | `src/worker/auth/session.ts`                                                                     |
| Write-key check of `/v1` and its cache                                | `src/worker/auth/write-keys.ts`                                                                  |
| `/api/products` and the key routes                                    | `src/worker/api/products.ts`, the ownership check `src/worker/api/own-product.ts`                |
| Origin check, which routes need a session                             | `src/worker/app.ts`                                                                              |
| Moving a product to another account                                   | `src/worker/services/product-moves.ts`, `src/worker/api/product-moves.ts`, table `product_moves` |
| `GET /v1/ping` (and `track`, `identify`: `docs/EVENTS.md`)            | `src/worker/ingest/index.ts`                                                                     |
| Every number (30 days, 60 s, 5 keys)                                  | `src/worker/limits.ts`                                                                           |
| Screens                                                               | `src/client/pages/` (`Login`, `Products`, `Product`, `Home`, `Keys`), `src/client/auth.tsx`      |

## Login providers

Catalyst keeps its own accounts and sessions. It has no passwords. A login provider only answers "who is this?" with a stable subject and a verified email. The var `LOGIN_PROVIDERS` (comma separated) picks which providers run, in button order.

| Provider   | Kind       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kwiktwik` | `redirect` | Google through KwikTwik common auth (`thecurio-auth` in kwiktwik/thecurious, app `catalyst`, service binding `AUTH`, entrypoint `CatalystAuth`). The button goes to `https://auth.kwiktwik.com/google/start`, which sends the browser back to `PUBLIC_URL/login/return/kwiktwik#thecurio_code=…`. Catalyst swaps the code, then revokes the common-auth session: it keeps only its own. The button shows only when the request's origin is `PUBLIC_URL`, the one origin auth.kwiktwik.com returns to. |
| `dev`      | `email`    | Type any email and you are that person. For `pnpm dev` and the e2e tests (`.dev.vars`: `LOGIN_PROVIDERS=dev`). It refuses every host but `localhost`, `127.0.0.1` and `[::1]`, even when named.                                                                                                                                                                                                                                                                                                       |

Routes, all under `/api/auth`:

- `GET providers`: `{ providers: [{ id, label, kind, startUrl }], signupOpen }`, only the ones that work on this host.
- `POST login/:provider` with `{ params }`. For a `redirect` provider, `params` holds every query and fragment parameter of the return URL (the page `/login/return/:provider` sends them). For `email`, it is `{ email }`. A provider not in `LOGIN_PROVIDERS` answers `404 unknown_provider`.

The account for a login is found in this order. The first match wins:

1. `identities` has this `(provider, subject)`: its account.
2. An account has this email: it gets this identity linked. That is how accounts from before a provider, or from another provider, are kept.
3. Sign-up is open: a new account and its identity. Closed: `403 signup_closed`, and nothing is made.

### Add a provider

1. Write `src/worker/auth/providers/<id>.ts` that exports a `LoginProvider` (`types.ts`). `start` says whether the button shows on this request's host, and where it goes. `finish` checks what came back and returns `{ subject, email }`, or throws `LoginFailed` with a status, a code and a sentence. Return only an email the provider has verified.
2. Add it to `allProviders` in `src/worker/auth/providers/index.ts`.
3. Put its id in `LOGIN_PROVIDERS`. Put its secrets in Worker secrets, not in code. Register `PUBLIC_URL/login/return/<id>` as the redirect URL at the provider.
4. Add tests next to `test/auth.test.ts`. `test/fake-auth.ts` shows how to fake a provider's service.

Never rename an id that is in use: `identities.provider` stores it.

### Without KwikTwik

Drop the `services` and `routes` entries from `wrangler.jsonc`, set `PUBLIC_URL` to your host, and set `LOGIN_PROVIDERS` to your own provider.

## Sessions

- A link opened without a session, like an approval, opens after Log in. The address waits in `sessionStorage`; after Log out it does not. The page where an agent signs in (docs/MCP.md) sends a person without a session to `/login?next=/oauth/authorize?…`; `next` with any other address is ignored.
- A login sets the cookie `catalyst_session`: 32 random bytes in base64url, HttpOnly, Secure, SameSite=Lax, path `/`, 30 days. The `sessions` row id is the SHA-256 of that token, so D1 holds no usable token. Log out deletes the row and the cookie; the old cookie then answers `401`.
- Every `/api` route except `GET /api/auth/providers` and `POST /api/auth/login/:provider` needs a live session, or answers `401 not_logged_in`. The app sends any `401` from `/api` to the Log in screen.
- A `POST`, `PATCH`, `PUT` or `DELETE` to `/api` whose `Origin` is neither the request's own origin nor `PUBLIC_URL` answers `403 forbidden_origin`. `/v1` has no Origin check; it uses the write key.
- `AUTH_LIMITER` (`wrangler.jsonc`, 10 a minute) counts login attempts per `cf-connecting-ip`. The eleventh answers `429 rate_limited`.

### Turn sign-up off

Set the var `ALLOW_SIGNUP` in `wrangler.jsonc` to `"false"` (any value but `"true"`) and deploy. A login by someone without an account then answers `403 signup_closed`, and the Log in screen says sign-up is closed. People with an account still log in.

## Products

With no product yet, `/products` asks one question, the product's name, and opens the new product's Home (docs/HOME.md).

`GET /api/products`, `POST /api/products` (`name`), `GET /api/products/:id`, `PATCH /api/products/:id` (rename). A product belongs to the account that created it, until it is moved to another one. Every `/api/products/:id/…` route first checks that the product belongs to the session's account and has no `deleted_at`; anything else answers `404 not_found`, so another account cannot tell the product exists. `DELETE /api/products/:id` sets `deleted_at`, and `GET /api/products/:id/settings` is what the Settings screen shows: docs/RETENTION.md. The menu, the addresses and the shared parts of the screens: docs/SCREENS.md.

### Move a product

**Settings → General → Move to another account.** The owner types the other account's email and the product's name. That person finds the product on `/products` and accepts or declines. Everything of a product hangs off its id, so a move changes `products.account_id` and nothing else: no flow, key or message notices.

| Route                                           | Who              | What it does                                                    |
| ----------------------------------------------- | ---------------- | --------------------------------------------------------------- |
| `GET /api/products/:id/move`                    | The owner        | `{ move: { to, created_at, expires_at } }`, or `null`           |
| `POST /api/products/:id/move` (`email`, `name`) | The owner        | Offers it. 10 a minute per account (`AUTH_LIMITER`), then `429` |
| `DELETE /api/products/:id/move`                 | The owner        | Takes the offer back                                            |
| `GET /api/moves`                                | The other person | `{ moves: [{ id, product_name, from, expires_at }] }`           |
| `POST /api/moves/:moveId/accept`, `…/decline`   | The other person | The product is theirs, or the offer is gone                     |

- The other account must exist: that person has logged in once. If not, the answer is `400 invalid_email`; no account is made and no email is sent.
- An offer ends by itself after 7 days (`productMoveMs`). A product has one at a time: the second is `409 move_waiting`. A row in `product_moves` is an offer that waits; the answer removes it, and the nightly prune removes one that ran out.
- An offer that was cancelled, answered or ran out, one of a deleted product, and one for somebody else all answer `404 not_found`.
- On Accept the owner, the log and the offer change in one batch. The old owner then gets `404` for the product and every link into it.
- A request with an `Authorization` header answers `403 person_only` on all of these, with a session or without. No tool of `/mcp` does any of it.
- **Write keys, agent keys and agents that signed in with the browser keep working**, also those the old owner still has. Revoke what the new owner should not share, before or after. Why a sign-in goes on: docs/MCP.md, "Browser sign-in".
- An approval that waits stays open, and the new owner decides it.
- Each step is a row in the log (docs/CHANGES.md). Older rows name the old owner by email.

## Write keys

`GET /api/products/:id/keys`, `POST /api/products/:id/keys` (`name`, `scope`), `DELETE /api/products/:id/keys/:keyId` (revoke).

- A key is `ck_` plus 32 random bytes in base64url (`ck_` and 43 characters). Only the create call returns it, in `secret`. D1 keeps its SHA-256 (`key_hash`) and its last 4 characters; the Home, Settings → Write keys and empty Events screens can create a key and embed it once straight into a copy-ready agent prompt (`src/worker/agent-prompt.ts`) that lives only in screen state. The Write keys screen also supports naming a key manually.
- A product has at most 5 active keys. The sixth create answers `409 key_limit`. The insert counts the active keys in the same statement, so two creates at once cannot both pass.
- `scope` is `full` (the default, and what every key from before it has) or `ingest`. An `ingest` key may call `ping`, `track`, `identify` and `unsubscribe`; `DELETE /v1/users/:user_id`, `POST /v1/resubscribe` and `GET /v1/message-events` answer it `403 key_scope`. The list shows it as "Limited access".
- An agent cannot make a write key. `request_write_key` (docs/MCP.md) gives a link to `/settings/keys/new?name=…`, where the person creates it, limited unless they choose full access, and sees it once.
- Revoke sets `revoked_at`. The row stays and is listed as revoked.

Agent keys (`ca_…`) are another kind, for `/mcp` only, and so is an agent's browser sign-in: docs/MCP.md.

### The `/v1` check

Every `/v1` route reads `Authorization: Bearer ck_…`, looks the hash up in `write_keys` (not revoked, product not deleted), and sets the product id and the key id (`INGEST_LIMITER` counts calls per key id). A missing header, a malformed key or an unknown or revoked key answers `401 invalid_key`.

Each isolate caches a live key for at most 60 seconds (`writeKeyCacheMs`), up to 10,000 keys. That is why a revoked key can keep working for up to a minute. Nothing clears the cache early.

A customer checks a key with:

```sh
curl https://<host>/v1/ping -H "Authorization: Bearer ck_…"
# {"ok":true,"product_id":"prod_…"}
```

## When it breaks

- **Everyone gets `401` on `/api` right after logging in.** The cookie is `Secure`: the browser drops it on plain `http` other than `localhost`. Open the app over `https` (or `pnpm dev` on `localhost`).
- **Every change answers `403 forbidden_origin`.** The app is served from a host that is not the request's own origin or `PUBLIC_URL`; set `PUBLIC_URL` in `wrangler.jsonc` to that host and deploy.
- **The Log in screen has no Google button.** The page is not on `PUBLIC_URL` (auth.kwiktwik.com only returns there), or `LOGIN_PROVIDERS` does not name `kwiktwik`, or the `AUTH` binding is missing.
- **Google login answers `401 login_failed`.** The one-minute code expired or was used already; log in again. If every login does this, check that `thecurio-auth` has the `CatalystAuth` entrypoint and lists `https://catalyst.kwiktwik.com` in `webOrigins` for app `catalyst`.
- **Login answers `429` for a whole office.** `AUTH_LIMITER` is per IP; many people behind one IP share the 10 a minute. Wait a minute.
- **A revoked key still works.** Wait 60 seconds (the cache). If it works after that, check `revoked_at` on its row (Wrangler login as in `docs/DEPLOY.md` section 1, not the preprod token): `pnpm exec wrangler d1 execute catalyst --remote --command "SELECT id, revoked_at FROM write_keys WHERE last4 = '<last 4>'"`.
- **A customer lost a key.** It cannot be shown again. They create a new one and revoke the old.
