# Accounts, products and write keys

A person signs up with an email and a password, creates products, and creates write keys for each product. A customer's server sends a write key on every `/v1` call; the key decides the product.

## Where the code is

| Part                                                          | File                                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Tables `accounts`, `sessions`, `products`, `write_keys`       | `src/worker/db/schema.ts`, `migrations/0002_accounts_products_keys.sql`                       |
| `/api/auth` routes and `AUTH_LIMITER`                         | `src/worker/auth/routes.ts`                                                                   |
| Password hash                                                 | `src/worker/auth/password.ts`                                                                 |
| Session cookie and the session check                          | `src/worker/auth/session.ts`                                                                  |
| Write-key check of `/v1` and its cache                        | `src/worker/auth/write-keys.ts`                                                               |
| `/api/products` and the key routes                            | `src/worker/api/products.ts`, the ownership check `src/worker/api/own-product.ts`             |
| Origin check, which routes need a session                     | `src/worker/app.ts`                                                                           |
| `GET /v1/ping` (and `track`, `identify`: `docs/EVENTS.md`)    | `src/worker/ingest/index.ts`                                                                  |
| Every number (password length, rounds, 30 days, 60 s, 5 keys) | `src/worker/limits.ts`                                                                        |
| Screens                                                       | `src/client/pages/` (`Signup`, `Login`, `Products`, `Product`, `Keys`), `src/client/auth.tsx` |

## Accounts and sessions

All under `/api/auth`: `GET signup` (whether sign-up is open), `POST signup`, `POST login`, `POST logout`, `GET me`.

- The password is 10 to 200 characters. D1 keeps `pbkdf2$100000$<salt>$<hash>` (PBKDF2-HMAC-SHA256, 16-byte salt, WebCrypto), never the password. An unknown email is hashed against a dummy hash, so it takes as long as a wrong password, and both answer `401 invalid_credentials` with the same sentence.
- Emails are stored lower case. Signup with an email that already has an account answers `409 email_taken`, from the check before the insert or, when two signups race, from the unique index on `accounts.email`. Any other insert failure answers `500 internal_error`.
- Signup and login set the cookie `catalyst_session`: 32 random bytes in base64url, HttpOnly, Secure, SameSite=Lax, path `/`, 30 days. The `sessions` row id is the SHA-256 of that token, so D1 holds no usable token. Log out deletes the row and the cookie; the old cookie then answers `401`.
- Every `/api` route except `GET signup`, `POST signup` and `POST login` needs a live session, or answers `401 not_logged_in`. The app sends any `401` from `/api` to the Log in screen.
- A `POST`, `PATCH`, `PUT` or `DELETE` to `/api` whose `Origin` is neither the request's own origin nor `PUBLIC_URL` answers `403 forbidden_origin`. `/v1` has no Origin check; it uses the write key.
- `AUTH_LIMITER` (`wrangler.jsonc`, 10 a minute) counts signup and login attempts per `cf-connecting-ip`. The eleventh answers `429 rate_limited`.

### Turn sign-up off

Set the var `ALLOW_SIGNUP` in `wrangler.jsonc` to `"false"` (any value but `"true"`) and deploy. `POST /api/auth/signup` then answers `403 signup_closed`, the Sign up screen says sign-up is closed, and log in keeps working for existing accounts.

## Products

`GET /api/products`, `POST /api/products` (`name`), `GET /api/products/:id`, `PATCH /api/products/:id` (rename). A product belongs to the account that created it. Every `/api/products/:id/…` route first checks that the product belongs to the session's account and has no `deleted_at`; anything else answers `404 not_found`, so another account cannot tell the product exists. There is no delete yet.

## Write keys

`GET /api/products/:id/keys`, `POST /api/products/:id/keys` (`name`), `DELETE /api/products/:id/keys/:keyId` (revoke).

- A key is `ck_` plus 32 random bytes in base64url (`ck_` and 43 characters). Only the create call returns it, in `secret`. D1 keeps its SHA-256 (`key_hash`) and its last 4 characters; the Keys screen shows the full key once, with a copy button.
- A product has at most 5 active keys. The sixth create answers `409 key_limit`. The insert counts the active keys in the same statement, so two creates at once cannot both pass.
- Revoke sets `revoked_at`. The row stays and is listed as revoked.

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
- **Login answers `429` for a whole office.** `AUTH_LIMITER` is per IP; many people behind one IP share the 10 a minute. Wait a minute.
- **A revoked key still works.** Wait 60 seconds (the cache). If it works after that, check `revoked_at` on its row (Wrangler login as in `docs/DEPLOY.md` section 1, not the preprod token): `pnpm exec wrangler d1 execute catalyst --remote --command "SELECT id, revoked_at FROM write_keys WHERE last4 = '<last 4>'"`.
- **A customer lost a key.** It cannot be shown again. They create a new one and revoke the old.
