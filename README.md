Catalyst sends a WhatsApp, an email, or another message when an event from a customer's app matches a rule.

One Worker holds the app, the database, the queues, and the schedule. Today a person can log in, create a product, and create write keys for it. A server checks a key with:

```sh
curl https://<host>/v1/ping -H "Authorization: Bearer ck_…"
# {"ok":true,"product_id":"prod_…"}
```

A missing, unknown, or revoked key answers `401` with the code `invalid_key`. A revoked key stops working within 60 seconds.

Log in is pluggable: the var `LOGIN_PROVIDERS` in `wrangler.jsonc` names the login providers in `src/worker/auth/providers/`. This deployment uses `kwiktwik` (Google through KwikTwik common auth); local development uses `dev`. To use your own (GitHub, any OIDC), add one file: [docs/ACCOUNTS.md](docs/ACCOUNTS.md#login-providers).

Sign-up is open while the var `ALLOW_SIGNUP` in `wrangler.jsonc` is `"true"`. Any other value closes it; people who already have an account still log in.

Local setup and deploy: [docs/DEPLOY.md](docs/DEPLOY.md). Accounts and write keys: [docs/ACCOUNTS.md](docs/ACCOUNTS.md).
