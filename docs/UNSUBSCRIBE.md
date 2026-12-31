# Unsubscribe

A person who gets a message can stop them, and Catalyst then sends that person no more marketing on that medium, or nothing at all: that is the **reach** of the unsubscribe (below, "Kind of message"). A **medium** is what a channel kind declares (`email`, `whatsapp`; docs/CHANNELS.md). An unsubscribe is for one medium of one product. It is not for one rule or one channel, and it does not reach the person's other mediums or other products.

## Where the code is

| Part                                                              | File                                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- |
| Table `suppressions`                                              | `src/worker/db/schema.ts`, `migrations/0007_suppressions.sql`       |
| Table `address_suppressions`                                      | the same, `migrations/0020_address_suppressions.sql`                |
| `reach` in both, and `transactional` on a message                 | the same, `migrations/0028_transactional.sql`                       |
| `chosen_at`, a reach chosen on a person's page                    | the same, `migrations/0029_chosen_reach.sql`                        |
| Table `bounced_addresses`, `source` in `address_suppressions`     | the same, `migrations/0032_bounces.sql`                             |
| Bounced addresses: check, add, allow again                        | `src/worker/bounces.ts`                                             |
| Read, add and remove a suppression                                | `src/worker/suppressions.ts`                                        |
| The token and the link                                            | `src/worker/unsubscribe/token.ts`, `signUnsubscribe` in `crypto.ts` |
| The public pages `/u/:token`                                      | `src/worker/unsubscribe/routes.ts`, `page.ts`                       |
| The check before a send                                           | `src/worker/pipeline/dispatch.ts`                                   |
| `List-Unsubscribe` headers and the email footer                   | `src/worker/channels/email.ts`                                      |
| `POST /v1/unsubscribe`, `POST /v1/resubscribe`                    | `src/worker/ingest/index.ts`                                        |
| What a person gets, on their page, `…/users/:userId/suppressions` | `src/client/pages/Person.tsx`, `src/worker/api/events.ts`           |

## The table

`suppressions` has one row per `(product_id, medium, user_id)`, with `created_at` and `source`: `link` (the page or the mail app's button), `api` (`/v1/unsubscribe`), `dashboard` (a person's page), `reply` (a `STOP`) or `provider` (in the settings of the messaging app). Unsubscribing again keeps the first row and its time, except that a newer `STOP` or stop at the provider updates it, and that one from everything replaces one from marketing. Subscribing again deletes it.

`address_suppressions` has one row per `(product_id, medium, address)`, for an unsubscribe of an address and not of a user (below, "Unsubscribe addresses"). The address is kept in the one spelling of the medium's kind (`normaliseAddress`, docs/CHANNELS.md), so `+91 98765 43210` and `919876543210` are one row. Kinds that share a medium must spell an address the same way. Unsubscribing it again keeps the first time with `marketing`, and takes the new one with `everything`. `source` is `complaint` when a person marked a message as spam (below, "Complaints"), else `null`.

`reach` in both tables is `marketing` or `everything`. A row from before there was one has `null`: it counts as `everything` when it came from a reply or was set on a person's page, and as `marketing` otherwise (`everythingIn` in `suppressions.ts`).

## Kind of message

A rule's message, or one message step of a flow, is **marketing** unless it is marked **transactional**: `transactional: true` on the rule or the step, "Kind of message" in the editor. Transactional is for what a person waits for because of something they did, like an order confirmation, a receipt or a delivery update. An offer, news or a reminder to buy is marketing, also right after an order.

This part is switched on by `transactional` in `PREVIEW_FEATURES` (docs/DEPLOY.md). A product with no transactional message sees no change either way.

| An unsubscribe with the reach | stops a marketing message | stops a transactional message |
| ----------------------------- | ------------------------- | ----------------------------- |
| `marketing`                   | yes                       | no                            |
| `everything`                  | yes                       | yes                           |

| How the person unsubscribed                        | Reach                                                  |
| -------------------------------------------------- | ------------------------------------------------------ |
| The link in a message, the mail app's button       | `marketing`                                            |
| In the settings of the messaging app (`provider`)  | `marketing`                                            |
| A typed `STOP` (`reply`)                           | `everything`                                           |
| `/v1/unsubscribe`, by user or by address; an agent | what the call says in `reach`, `marketing` when absent |
| A person's page                                    | the state chosen there                                 |
| Marking a message as spam (`complaint`)            | `everything`                                           |

- **The wider one counts.** With a row for the user and one for the address, the one that stops more decides. A narrower unsubscribe never takes back a wider one: a click on the link after a `STOP` changes nothing.
- **A person's page sets exactly what is chosen**, also from nothing back to no marketing, and for that person only. The row of their address stays as it is, because others may have the same address: it goes on stopping everything for them. `suppressions.chosen_at` keeps when "no marketing" was chosen, and an `everything` of the address from before that no longer counts for this person. One made after it does, also when the address had one already. A complaint always counts, whenever it was made (below, "Complaints").
- **Subscribing again takes back everything**, whatever the reach was.
- **A transactional email** has no `List-Unsubscribe` header and no footer. A transactional message that uses `{{ unsubscribe_url }}` is refused, because the link would not stop it: `400` on a rule, a problem on a flow, which cannot be published with it.
- **A template the provider lists as marketing** cannot be a transactional message (docs/CHANNELS.md, "Templates"). A rule that is on is refused, and a flow with it has a problem and is not published.
- It is not counted by the message cap and not stopped by it, and goes out first when more is due than one minute can send (docs/RULES.md). Allowed hours hold for it only when its step has them.
- Turning on a rule, or publishing a flow, with transactional messages asks first and says how many there are. The log keeps the number (docs/CHANGES.md).

**With the switch off** nothing can be marked. A message marked before stays marked, and can be taken back. Until the switch is on again **every** unsubscribe stops it, whatever its reach, so nobody who unsubscribed gets it. It still has no link and no footer, is not counted, and goes first: it never turns into a marketing message without a word. Unsubscribes keep their reach in the table; screens and events say `everything`, which is what they stop then.

## The check

`dispatch` looks for a row of the user, and for one of the address it is about to send to, on every attempt, after it found the address and before it renders the message. A row whose reach covers the message ends the delivery `skipped: unsubscribed` and the channel is not called. So a delivery that was waiting, or was between two retries, is skipped too when its time comes. A kind with no `recipientTrait` (the webhook) has no check and no link, even when a row for its medium exists.

**Send test** on a channel starts from an address, not a user. It looks for people of the product who have that address, however it is written, and answers `409 unsubscribed` without a send when one of them, or the address itself, unsubscribed from the kind's medium (`unsubscribedAt` in `suppressions.ts`). Its message is marketing; **Send to me** of a flow goes by the kind of each message. The link in a test message is for the sample user `catalyst_test_user`, so using it unsubscribes nobody real.

## Bounced addresses

When a message bounces for good, the address cannot be delivered to, and sending to it again harms how all your messages are delivered. So Catalyst keeps the address in `bounced_addresses`, one row per `(product_id, medium, address)`, and every later message to it is `skipped: address_bounced` without a call to the provider. Transactional messages too: this is about the address, not about what the person wants. It is checked before the unsubscribes, in the same places: a send, **Send test** (`409 address_bounced`), Test of a rule or flow, and a flow's `reachable`. It needs a channel with delivery updates on (docs/CHANNELS.md); only a provider that names the bounce in its answer to the send does without. The address counts for the medium, so a bounce on one email channel stops it on every other.

- **A bounce that is only for now** (a full mailbox) is shown on the message and stops nothing.
- **It is about the address the message went to.** A person with a new address gets messages there. Going back to the old address stops them again.
- **Only a person allows the address again**: "Allow this address again" on the page of someone who has it (`DELETE /api/products/:id/users/:userId/bounces/:medium`), or by approving what an agent asked for (`resubscribe_person` with `bounced_address`). It counts for everybody with that address, and is in the log (docs/CHANGES.md). No way to subscribe again does it: not the switch, the link, `START` or `/v1/resubscribe`.
- The row stays, with the time in `allowed_at`. A report about a bounce from before that changes nothing, so an old one that comes again does not stop the address. A newer bounce does.
- The provider may keep its own list of such addresses. Take the address off there too.

## Complaints

A person who marks a message as spam gets nothing more on that medium, transactional messages included. It is a row in `address_suppressions` with reach `everything` and source `complaint`, so it holds for everybody with the address, and later messages are `skipped: unsubscribed`. It replaces a narrower unsubscribe of the address.

"No marketing" on a person's page does not narrow it: the choice is refused with `409 complained`, for everybody with the address. Every way a person has back removes it, "Gets everything" on the page too. `/v1/resubscribe` with `addresses` does not: the person did this themselves.

## The link

`<PUBLIC_URL>/u/<token>`. The token is `<payload>.<signature>`:

- payload: base64url of the JSON array `[product_id, medium, user_id]`
- signature: base64url of HMAC-SHA256 over the payload's text, with a key derived from `ENCRYPTION_KEY` by HKDF (info `catalyst-unsubscribe`)

It does not expire, and the same person always gets the same link. The link of a user id that was merged into another person unsubscribes that person (docs/MERGE.md). A rule puts it in a message with `{{ unsubscribe_url }}`. An email gets it without that (docs/CHANNELS.md, the email kinds); a WhatsApp message has it only when the rule passes it as a template variable.

| Request                      | Does                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /u/:token`              | Shows "Stop emails from Acme?" with one button, or the unsubscribed page when the person already is. Changes nothing, because mail scanners open links.             |
| `POST /u/:token`             | Stores the row and shows "You will not get emails from Acme again" with **Subscribe again**. A mail app's `List-Unsubscribe=One-Click` (RFC 8058) is the same call. |
| `POST /u/:token/resubscribe` | Deletes the row, and the one of the address the person has now.                                                                                                     |
| Any of them, a changed token | `404` and a page that says the link does not work. Changes nothing.                                                                                                 |

The pages need no login and no JavaScript. When the product has a transactional message that is live, they say "marketing emails" instead of "emails", so nobody is promised silence they do not get.

## STOP and START replies

A channel that takes provider callbacks (docs/CHANNELS.md, "Provider callbacks") also reads replies. `STOP` unsubscribes and `START` subscribes again, whichever way the person unsubscribed. A `STOP` stops everything on the medium, transactional messages too. The code is `src/worker/pipeline/replies.ts`.

A reply comes from an address, and an unsubscribe is per user. So it is written for every user of the product whose trait holds that address, however it is spelled, and for the user Catalyst sent to when the provider spells the address another way or hides it.

- **A reply no user matches is not stored.** The log line `reply_unmatched` says so. If a user with that number is added later, they are not unsubscribed. A `START` still undoes an unsubscribe of its address.
- **Order:** the row keeps the time the person wrote. A `START` written before the latest `STOP` changes nothing when it arrives late. A `STOP` that arrives after a newer `START` does unsubscribe: when in doubt, Catalyst does not send.

## Stops at the provider

A person can also stop a business inside the messaging app. A channel with delivery updates on reads that in two ways: the provider says so when it happens, and it refuses the next message because of it (docs/CHANNELS.md, `optedOut`). Both unsubscribe the person from marketing, with source `provider`, found by address as for a `STOP`; a refusal also finds whoever the message was for. When the person resumes there, they are subscribed again, whichever way they unsubscribed, as with `START`.

**Order:** the table `provider_resumes` keeps when a person last resumed at the provider. A stop from before that, which arrives after it, changes nothing: there both come from one switch, and the later setting is the one that counts. A resume from before the latest stop changes nothing either. The rows are pruned with the log of changes (docs/RETENTION.md).

## From your own server

For an app with its own preference switch, or your own webhook that saw a `STOP`:

```sh
curl -X POST https://<host>/v1/unsubscribe -H "Authorization: Bearer ck_…" \
  -d '{"user_id": "u_42", "medium": "whatsapp"}'
# 200 {"ok":true,"user_id":"u_42","medium":"whatsapp"}

curl -X POST https://<host>/v1/resubscribe -H "Authorization: Bearer ck_…" \
  -d '{"user_id": "u_42", "medium": "whatsapp"}'
```

`"reach": "everything"` stops transactional messages too. Without it, or with `"marketing"`, they still go out; another value answers `400 invalid_body`. `/v1/resubscribe` has no reach.

Both answer `200` when repeated, and for a user Catalyst has not seen yet. A medium no registered kind has answers `400 invalid_body`, and the message lists the mediums. The write key, the rate limit and the body size are those of every `/v1` route (docs/EVENTS.md).

### Unsubscribe addresses

`addresses` in place of `user_id` stops addresses: every user of the product who has one, now or later, is skipped as `unsubscribed`. Use it for a do-not-contact list, or for an opt-out you know only by its number.

```sh
curl -X POST https://<host>/v1/unsubscribe -H "Authorization: Bearer ck_…" \
  -d '{"addresses": ["+91 98765 43210", "nonsense"], "medium": "whatsapp"}'
# 200 {"ok":true,"medium":"whatsapp","addresses":1,"invalid":["nonsense"]}
```

One call takes 1 to 1000 addresses in at most 256 KB, with one `reach` for all, and a key may make 1000 calls a minute. `addresses` in the answer counts the different valid ones, and `invalid` lists those that are none, which were left out. When none is valid the answer is `400 invalid_body`.

`POST /v1/resubscribe` with the same body undoes it. It does not touch what a person did themselves: whoever unsubscribed by a link, a `STOP`, a complaint or their user id stays unsubscribed. The other way round, every way a person has back (the page, `START`, the switch on their page, `/v1/resubscribe` with their `user_id`) also removes the row of the address they have at that moment, because it would stop them all the same.

## Tell your server

With a URL for message events set, each change a person, the provider or an agent makes, and each address that bounces for good, is posted there as `subscription.unsubscribed` or `subscription.resubscribed` (docs/MESSAGE_EVENTS.md, "Subscriptions"). Use it to keep your own preference switch right.

## When it breaks

- **Every link in messages already sent answers `404`.** `ENCRYPTION_KEY` changed, so the old signatures no longer match. Put the old key back (docs/DEPLOY.md: keep a copy).
- **Links open the wrong host.** They are built from the var `PUBLIC_URL`. After a move to a new host, keep the old one serving Catalyst: the links in old messages point there.
- **A delivery ends `failed` with "No unsubscribe link could be made".** `PUBLIC_URL` is empty or not an address. Set it in `wrangler.jsonc` and deploy.
