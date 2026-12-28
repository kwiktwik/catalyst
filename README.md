Catalyst sends a WhatsApp, an email, or another message when an event from a customer's app matches a rule.

One Worker holds the app, the database, the queues, and the schedule. Today a person can log in, create a product, create write keys for it, and send events that show on the Events screen. A server checks a key with:

```sh
curl https://<host>/v1/ping -H "Authorization: Bearer ck_…"
# {"ok":true,"product_id":"prod_…"}
```

A missing, unknown, or revoked key answers `401` with the code `invalid_key`. A revoked key stops working within 60 seconds.

Log in is pluggable: the var `LOGIN_PROVIDERS` in `wrangler.jsonc` names the login providers in `src/worker/auth/providers/`. This deployment uses `kwiktwik` (Google through KwikTwik common auth); local development uses `dev`. To use your own (GitHub, any OIDC), add one file: [docs/ACCOUNTS.md](docs/ACCOUNTS.md#login-providers).

Sign-up is open while the var `ALLOW_SIGNUP` in `wrangler.jsonc` is `"true"`. Any other value closes it; people who already have an account still log in.

A server sends an event with:

```sh
curl -X POST https://<host>/v1/track -H "Authorization: Bearer ck_…" \
  -d '{"event": "order_paid", "user_id": "u_42", "event_id": "order_paid:981"}'
# 202 {"ok":true,"event_id":"order_paid:981"}
```

The same `event_id` twice is stored once. `POST /v1/identify` writes a user's traits. `POST /v1/unsubscribe` and `POST /v1/resubscribe` (`{"user_id": "u_42", "medium": "email"}`) stop and allow marketing, or with `"reach": "everything"` all messages, to a user: [docs/UNSUBSCRIBE.md](docs/UNSUBSCRIBE.md).

`DELETE /v1/users/u_42` removes a user. How long data is kept, and deleting a user or a product: [docs/RETENTION.md](docs/RETENTION.md).

A coding agent can look at a product over MCP at `https://<host>/mcp`, and set it up. It signs in with the browser, or uses a key from the Agents screen. A person approves whatever sends or deletes: [docs/MCP.md](docs/MCP.md).

Local setup and deploy: [docs/DEPLOY.md](docs/DEPLOY.md). Accounts and write keys: [docs/ACCOUNTS.md](docs/ACCOUNTS.md). Events, traits and the events consumer: [docs/EVENTS.md](docs/EVENTS.md).
