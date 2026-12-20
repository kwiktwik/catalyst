Catalyst sends a WhatsApp, an email, or another message when an event from a customer's app matches a rule.

One Worker holds the app, the database, the queues, and the schedule. Today a person can sign up, create a product, and create write keys for it. A server checks a key with:

```sh
curl https://<host>/v1/ping -H "Authorization: Bearer ck_…"
# {"ok":true,"product_id":"prod_…"}
```

A missing, unknown, or revoked key answers `401` with the code `invalid_key`. A revoked key stops working within 60 seconds.

Sign-up is open while the var `ALLOW_SIGNUP` in `wrangler.jsonc` is `"true"`. Any other value closes it; log in keeps working.

Local setup and deploy: [docs/DEPLOY.md](docs/DEPLOY.md). Accounts and write keys: [docs/ACCOUNTS.md](docs/ACCOUNTS.md).
