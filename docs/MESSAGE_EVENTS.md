# Message events

What became of each message, posted to your own server: Catalyst sends one signed event when a message is sent, delivered, read, failed or skipped, when a person unsubscribes or subscribes again, and when an address bounces for good. It is off until a URL is set for the product. Without one nothing is stored and nothing is posted.

## Where the code is

| Part                                                       | File                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Tables `message_event_urls`, `message_events`; the trigger | `src/worker/db/schema.ts`, `migrations/0023_message_events.sql`                       |
| The events of a subscription                               | `src/worker/suppressions.ts`, `bounces.ts`, `migrations/0026_subscription_events.sql` |
| Read, set and remove the URL                               | `src/worker/services/message-events.ts`, `src/worker/api/products.ts`                 |
| Posting and trying again                                   | `src/worker/pipeline/message-events.ts`, called from `scheduled.ts` and `queue.ts`    |
| Reading them again: table `message_event_log`, its trigger | `src/worker/services/message-event-list.ts`, `migrations/0036_message_event_log.sql`  |
| The signed POST, shared with the `webhook` channel kind    | `src/worker/signed-post.ts`                                                           |
| The card on Settings                                       | `src/client/pages/Settings.tsx`                                                       |

## Set it up

**Settings → Message events**: a URL and a signing secret of at least 16 characters. The URL follows the rules of the `webhook` kind (docs/CHANNELS.md): `https://`, a host name, no redirects. Saving posts a signed `{ "type": "ping" }` that must be answered with a `2xx` within 10 seconds, else `422 verify_failed` and nothing is saved. The secret is stored encrypted and never shown again. Leave it empty later to keep it.

`GET`, `PUT` (`{ "url", "secret" }`) and `DELETE /api/products/:id/message-events`. The answer is `{ "message_events": { "url", "last_ok_at", "last_error", "waiting" } }`, or `null` in it when no URL is set. An agent sees the same in `check_setup`; only a person sets it. Setting and removing it each leave a row in the log (docs/CHANGES.md).

**Remove URL** also drops the events that still wait, and those that could be [read again](#read-them-again).

## What you get

```
Content-Type: application/json
Idempotency-Key: <id of the event>
X-Catalyst-Timestamp: <unix seconds>
X-Catalyst-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>

{ "id": "mev_…", "type": "message.delivered", "at": "2026-12-27T10:00:00.000Z",
  "product_id": "prod_…", "delivery_id": "dlv_…",
  "rule": { "id": "rule_…", "name": "Welcome" }, "flow": null, "step_id": null,
  "event_id": "order_paid:o_1", "user_id": "u_1",
  "provider_message_id": "wamid.…", "reason": null, "transactional": false }
```

| `type`                              | When                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `message.sent`                      | The provider took the message.                                                                                                        |
| `message.delivered`, `message.read` | The provider says so. Only kinds with delivery updates have these. A message that is read without a "delivered" before it gives both. |
| `message.failed`                    | It ended without being sent, or the provider said later that it could not deliver it.                                                 |
| `message.skipped`                   | Catalyst did not send it.                                                                                                             |

- `at` is when it happened. For delivered and read that is the provider's time.
- `rule` is `null` for a flow's message, `flow` and `step_id` are `null` for a rule's. The name is the one it had at that time.
- `reason` is set for failed and skipped: the code or sentence that Messages shows (`unsubscribed`, `no_address`, `rule_off`, …). `bounced` is a message that bounced for good; it can come after a `message.delivered`.
- **Someone a flow held out** (docs/FLOWS.md, "Holdout and goal") gives one `message.skipped` with the reason `holdout` for the whole flow, not one per message. No message was made, so `delivery_id` and `step_id` are `null`; `flow`, `event_id` and `user_id` say which flow, for which event, and who.
- `provider_message_id` is `null` when the provider gave none.
- `transactional` says which kind of message it is: `true` for transactional, `false` for marketing (docs/UNSUBSCRIBE.md, "Kind of message").
- A message on the slow ladder (docs/RULES.md, "Not now for this person") is no failure until the last try, so it can give more than one `message.sent`, each with its own `provider_message_id`.
- Only what happens after the URL was set is posted. A test message and **Send test** give no event.

### Subscriptions

```
{ "id": "mev_…", "type": "subscription.unsubscribed", "at": "2026-12-28T10:00:00.000Z",
  "product_id": "prod_…", "medium": "whatsapp", "reach": "everything", "source": "reply",
  "user_ids": ["u_1"], "address": "919800000000" }
```

`subscription.unsubscribed` when a person will get no more messages, or no more marketing, on a medium, `subscription.resubscribed` when they get everything again.

- `source` is how: `link` (the page in a message, or the mail app's button), `reply` (`STOP` and `START`), `provider` (in the messaging app), `dashboard` (a person on the user's page, also when they approved what an agent asked for) or `agent` (an agent unsubscribed them). Two more are about an address: `bounce` (it bounced for good) and `complaint` (a person marked a message as spam). Both say `everything`.
- **After a `bounce`** `subscription.resubscribed` comes only when a person allows the address again, with source `dashboard`, and not for users who are unsubscribed too. Someone who subscribes again while their address is stopped gives no event, because they still get nothing (docs/UNSUBSCRIBE.md, "Bounced addresses").
- **Not for your own calls** to `/v1/unsubscribe` and `/v1/resubscribe`: your server knows of those.
- `reach` is what the person unsubscribed from: `marketing`, and transactional messages still go out, or `everything` (docs/UNSUBSCRIBE.md, "Kind of message"). Someone who goes from one to the other gives another `subscription.unsubscribed` with the new reach. A `resubscribed` always says `everything`, and so does every event while `transactional` is switched off (docs/DEPLOY.md).
- `user_ids` are the users whose subscription changed, more than one when they share the address a reply came from, or that bounced. It is empty when no user has the address: a `START` took back its unsubscribe, or it bounced or complained.
- `address` is the one the reply came from or that bounced or complained, else the one the user has now, in the one spelling of the medium. `null` when there is none, or the users have different ones.
- **A merge** on the screen or by an agent that makes a person unsubscribed gives one with the source `dashboard`; your own call to `/v1/merge` does not (docs/MERGE.md). Events from before a merge keep the old user id.
- `at` is when Catalyst made the change, so sorting by it gives the state that counts now, also when a reply arrived late.
- A repeat, like a second click on the link, changes nothing and gives no event.

Check the signature as for the `webhook` kind (docs/CHANNELS.md, "Verify the signature on your server"). Answer `2xx` quickly and do the work afterwards. The same event can come twice, always with the same `id`, and events can come in another order than they happened: use `id` to drop repeats and `at` to sort.

## Read them again

For a server that was down for longer than the tries last, or that lost some: every event of the last 7 days, posted or not, those of subscriptions too.

```sh
# The key needs full access (docs/ACCOUNTS.md).
curl "https://<host>/v1/message-events?since=2026-12-27T10:00:00Z" -H "Authorization: Bearer ck_…"
# 200 {"events":[{"id":"mev_…","type":"message.sent",…}],"next_after":"1798365600000.81","more":true}
curl "https://<host>/v1/message-events?after=1798365600000.81" -H "Authorization: Bearer ck_…"
```

- Send either `since`, an ISO 8601 time with `Z` or an offset (`+` is `%2B` in a URL), or `after`, the `next_after` of the answer before. Both or neither is `400 invalid_query`. `limit` is 1 to 100, and 100 when left out.
- Each event is the JSON that is posted, with the same `id`. So drop what you had by its `id`.
- **The order is the one they were stored in**, not `at`. `since` asks for the time of storing too. An event that Catalyst learns of late, like a delivery reported hours after it, comes at the end and not behind a cursor you already used: whoever goes on from the last `next_after` misses none.
- `more: false` is the end for now. `next_after` is always there; ask with it again later for what came since. `since` a little before your server went down is safer than the exact time.
- An event can be listed for 7 days after it was stored (`limits.messageEvents.keptDays`). A `since` or `after` from before that gives what there still is.
- Without a URL no event is made, so there is nothing to list: `409 message_events_off`. Events from before this route existed are not in the list.
- It counts for `INGEST_LIMITER` like every `/v1` call (docs/EVENTS.md).

The trigger `message_events_log` copies each row of `message_events` to `message_event_log` as it is stored. The row to post is deleted once it is posted; the copy stays until the nightly prune (docs/RETENTION.md). `stored_at` comes from the clock of the database and never goes back within a product, and `seq` is never used twice, so the two together are the cursor. A migration that makes `message_events` again has to make this trigger again too.

## How it is posted

The trigger `deliveries_message_events` adds the event to `message_events` in the same write that changes the delivery, so no path that ends a message can forget it, and none is lost when a Worker stops half way. The event of a subscription is written by the functions in `suppressions.ts` and `bounces.ts`, in the batch that changes the rows; every path goes through them and has to say who made the change. SQLite drops a trigger with its table: a migration that makes `deliveries` again has to make the trigger again too.

The every-minute cron queues one message on `catalyst-sends` for each product with events that are due. The consumer claims 20, posts 5 at a time and deletes the ones answered with a `2xx`. A full page asks for the next one at once. So an event arrives about a minute after it happened.

Any other answer, a timeout (10 seconds) or a network error is tried again after 1 minute, 5 minutes, 30 minutes, 2, 6, 12 and 24 hours. After the eighth try the event is dropped, about two days after the first. When a whole round of posts fails, the URL counts as down: the rest is not tried, and everything that is due waits for its next step. Settings shows the last error, when the URL last accepted an event, and how many wait. Saving the URL again makes all that wait due at once.

Deleting a user deletes the events about them that still wait or could be read again, and takes them out of one that names others too. Those already posted are on your server.
