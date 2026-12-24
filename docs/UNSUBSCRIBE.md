# Unsubscribe

A person who gets a message can stop them, and Catalyst then sends nothing more to that person on that medium. A **medium** is what a channel kind declares (`email`, `whatsapp`; docs/CHANNELS.md). An unsubscribe is for one medium of one product. It is not for one rule or one channel, and it does not reach the person's other mediums or other products.

## Where the code is

| Part                                                            | File                                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------- |
| Table `suppressions`                                            | `src/worker/db/schema.ts`, `migrations/0007_suppressions.sql`       |
| Read, add and remove a suppression                              | `src/worker/suppressions.ts`                                        |
| The token and the link                                          | `src/worker/unsubscribe/token.ts`, `signUnsubscribe` in `crypto.ts` |
| The public pages `/u/:token`                                    | `src/worker/unsubscribe/routes.ts`, `page.ts`                       |
| The check before a send                                         | `src/worker/pipeline/dispatch.ts`                                   |
| `List-Unsubscribe` headers and the email footer                 | `src/worker/channels/email-resend.ts`                               |
| `POST /v1/unsubscribe`, `POST /v1/resubscribe`                  | `src/worker/ingest/index.ts`                                        |
| The switches on a person's page, `…/users/:userId/suppressions` | `src/client/pages/Person.tsx`, `src/worker/api/events.ts`           |

## The table

`suppressions` has one row per `(product_id, medium, user_id)`, with `created_at` and `source`: `link` (the page or the mail app's button), `api` (`/v1/unsubscribe`), `dashboard` (a person's page) or `reply` (a `STOP`). Unsubscribing again keeps the first row, except that a newer `STOP` updates it. Subscribing again deletes it.

## The check

`dispatch` looks for the row on every attempt, after it found the address and before it renders the message. A row ends the delivery `skipped: unsubscribed` and the channel is not called. So a delivery that was waiting, or was between two retries, is skipped too when its time comes. A kind with no `recipientTrait` (the webhook) has no check and no link, even when a row for its medium exists.

**Send test** on a channel starts from an address, not a user. It looks for people of the product who have that address, however it is written, and answers `409 unsubscribed` without a send when one of them unsubscribed from the kind's medium (`unsubscribedAt` in `suppressions.ts`). The link in a test message is for the sample user `catalyst_test_user`, so using it unsubscribes nobody real.

## The link

`<PUBLIC_URL>/u/<token>`. The token is `<payload>.<signature>`:

- payload: base64url of the JSON array `[product_id, medium, user_id]`
- signature: base64url of HMAC-SHA256 over the payload's text, with a key derived from `ENCRYPTION_KEY` by HKDF (info `catalyst-unsubscribe`)

It does not expire, and the same person always gets the same link. A rule puts it in a message with `{{ unsubscribe_url }}`. An email gets it without that (docs/CHANNELS.md, kind `email_resend`); a WhatsApp message has it only when the rule passes it as a template variable.

| Request                      | Does                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /u/:token`              | Shows "Stop emails from Acme?" with one button, or the unsubscribed page when the person already is. Changes nothing, because mail scanners open links.             |
| `POST /u/:token`             | Stores the row and shows "You will not get emails from Acme again" with **Subscribe again**. A mail app's `List-Unsubscribe=One-Click` (RFC 8058) is the same call. |
| `POST /u/:token/resubscribe` | Deletes the row.                                                                                                                                                    |
| Any of them, a changed token | `404` and a page that says the link does not work. Changes nothing.                                                                                                 |

The pages need no login and no JavaScript.

## STOP and START replies

A channel that takes provider callbacks (docs/CHANNELS.md, "Provider callbacks") also reads replies. `STOP` unsubscribes and `START` subscribes again, whichever way the person unsubscribed. The code is `src/worker/pipeline/replies.ts`.

A reply comes from an address, and an unsubscribe is per user. So it is written for every user of the product whose trait holds that address, however it is spelled, and for the user Catalyst sent to when the provider spells the address another way or hides it.

- **A reply no user matches is not stored.** The log line `reply_unmatched` says so. If a user with that number is added later, they are not unsubscribed.
- **Order:** the row keeps the time the person wrote. A `START` written before the latest `STOP` changes nothing when it arrives late. A `STOP` that arrives after a newer `START` does unsubscribe: when in doubt, Catalyst does not send.

## From your own server

For an app with its own preference switch, or your own webhook that saw a `STOP`:

```sh
curl -X POST https://<host>/v1/unsubscribe -H "Authorization: Bearer ck_…" \
  -d '{"user_id": "u_42", "medium": "whatsapp"}'
# 200 {"ok":true,"user_id":"u_42","medium":"whatsapp"}

curl -X POST https://<host>/v1/resubscribe -H "Authorization: Bearer ck_…" \
  -d '{"user_id": "u_42", "medium": "whatsapp"}'
```

Both answer `200` when repeated, and for a user Catalyst has not seen yet. A medium no registered kind has answers `400 invalid_body`, and the message lists the mediums. The write key, the rate limit and the body size are those of every `/v1` route (docs/EVENTS.md).

## When it breaks

- **Every link in messages already sent answers `404`.** `ENCRYPTION_KEY` changed, so the old signatures no longer match. Put the old key back (docs/DEPLOY.md: keep a copy).
- **Links open the wrong host.** They are built from the var `PUBLIC_URL`. After a move to a new host, keep the old one serving Catalyst: the links in old messages point there.
- **A delivery ends `failed` with "No unsubscribe link could be made".** `PUBLIC_URL` is empty or not an address. Set it in `wrangler.jsonc` and deploy.
