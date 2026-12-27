# Message events

What became of each message, posted to your own server: Catalyst sends one signed event when a message is sent, delivered, read, failed or skipped. It is off until a URL is set for the product. Without one nothing is stored and nothing is posted.

## Where the code is

| Part                                                       | File                                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Tables `message_event_urls`, `message_events`; the trigger | `src/worker/db/schema.ts`, `migrations/0023_message_events.sql`                    |
| Read, set and remove the URL                               | `src/worker/services/message-events.ts`, `src/worker/api/products.ts`              |
| Posting and trying again                                   | `src/worker/pipeline/message-events.ts`, called from `scheduled.ts` and `queue.ts` |
| The signed POST, shared with the `webhook` channel kind    | `src/worker/signed-post.ts`                                                        |
| The card on Settings                                       | `src/client/pages/Settings.tsx`                                                    |

## Set it up

**Settings → Message events**: a URL and a signing secret of at least 16 characters. The URL follows the rules of the `webhook` kind (docs/CHANNELS.md): `https://`, a host name, no redirects. Saving posts a signed `{ "type": "ping" }` that must be answered with a `2xx` within 10 seconds, else `422 verify_failed` and nothing is saved. The secret is stored encrypted and never shown again. Leave it empty later to keep it.

`GET`, `PUT` (`{ "url", "secret" }`) and `DELETE /api/products/:id/message-events`. The answer is `{ "message_events": { "url", "last_ok_at", "last_error", "waiting" } }`, or `null` in it when no URL is set. An agent sees the same in `check_setup`; only a person sets it. Setting and removing it each leave a row in the log (docs/CHANGES.md).

**Remove URL** also drops the events that still wait.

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
  "provider_message_id": "wamid.…", "reason": null }
```

| `type`                              | When                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `message.sent`                      | The provider took the message.                                                                                                        |
| `message.delivered`, `message.read` | The provider says so. Only kinds with delivery updates have these. A message that is read without a "delivered" before it gives both. |
| `message.failed`                    | It ended without being sent, or the provider said later that it could not deliver it.                                                 |
| `message.skipped`                   | Catalyst did not send it.                                                                                                             |

- `at` is when it happened. For delivered and read that is the provider's time.
- `rule` is `null` for a flow's message, `flow` and `step_id` are `null` for a rule's. The name is the one it had at that time.
- `reason` is set for failed and skipped: the code or sentence that Messages shows (`unsubscribed`, `no_address`, `rule_off`, …).
- `provider_message_id` is `null` when the provider gave none.
- A message on the slow ladder (docs/RULES.md, "Not now for this person") is no failure until the last try, so it can give more than one `message.sent`, each with its own `provider_message_id`.
- Only what happens after the URL was set is posted. A test message and **Send test** give no event.

Check the signature as for the `webhook` kind (docs/CHANNELS.md, "Verify the signature on your server"). Answer `2xx` quickly and do the work afterwards. The same event can come twice, always with the same `id`, and events can come in another order than they happened: use `id` to drop repeats and `at` to sort.

## How it is posted

The trigger `deliveries_message_events` adds the event to `message_events` in the same write that changes the delivery, so no path that ends a message can forget it, and none is lost when a Worker stops half way. SQLite drops a trigger with its table: a migration that makes `deliveries` again has to make the trigger again too.

The every-minute cron queues one message on `catalyst-sends` for each product with events that are due. The consumer claims 20, posts 5 at a time and deletes the ones answered with a `2xx`. A full page asks for the next one at once. So an event arrives about a minute after it happened.

Any other answer, a timeout (10 seconds) or a network error is tried again after 1 minute, 5 minutes, 30 minutes, 2, 6, 12 and 24 hours. After the eighth try the event is dropped, about two days after the first. When a whole round of posts fails, the URL counts as down: the rest is not tried, and everything that is due waits for its next step. Settings shows the last error, when the URL last accepted an event, and how many wait. Saving the URL again makes all that wait due at once.

Deleting a user deletes the events about them that still wait. Those already posted are on your server.
