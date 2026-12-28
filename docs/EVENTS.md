# Events in

A customer's server sends an event with one HTTP call. Catalyst puts it on the `catalyst-events` queue, the events consumer stores it in D1, and it shows on the Events screen. `identify` writes a user's traits straight to D1.

## Where the code is

| Part                                                           | File                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Tables `events`, `event_names`, `profiles`                     | `src/worker/db/schema.ts`, `migrations/0003_events_profiles.sql`          |
| `POST /v1/track`, `track/batch`, `identify`, `INGEST_LIMITER`  | `src/worker/ingest/index.ts`                                              |
| The queue message and the `occurred_at` rule                   | `src/worker/pipeline/event-message.ts`                                    |
| What an event did: `events.outcomes`                           | `src/worker/pipeline/outcomes.ts`, `migrations/0010_outcomes.sql`         |
| Trait merge (one SQL statement)                                | `src/worker/pipeline/profiles.ts`                                         |
| The events consumer (store, then match rules: docs/RULES.md)   | `src/worker/pipeline/process-event.ts`, called from `src/worker/queue.ts` |
| `GET /api/products/:id/events`, `event-names`, `users/:userId` | `src/worker/api/events.ts`                                                |
| `GET /api/products/:id/users`, `users/:userId/timeline`        | `src/worker/api/people.ts`                                                |
| Screens                                                        | `src/client/pages/`: `Events.tsx`, `People.tsx`, `Person.tsx`, `Home.tsx` |

## `POST /v1/track`

```sh
curl -X POST https://<host>/v1/track \
  -H "Authorization: Bearer ck_…" \
  -H "Content-Type: application/json" \
  -d '{"event": "order_paid", "user_id": "u_42", "event_id": "order_paid:981"}'
# 202 {"ok":true,"event_id":"order_paid:981"}
```

Body: `event` (1 to 100 characters) and `user_id` (1 to 200) are required. Optional: `event_id` (1 to 200), `occurred_at` (ISO 8601 with `Z` or an offset), `properties` and `traits` (JSON objects). The body is read as JSON whatever its `Content-Type`.

In order:

1. The write key (`401 invalid_key`, see `docs/ACCOUNTS.md`).
2. `INGEST_LIMITER`, keyed by the write key's id: 1000 calls a minute on every `/v1` route, then `429 rate_limited`.
3. A body over 32 KB answers `413 body_too_large`. Any other problem answers `400 invalid_body`, and the message names the field.
4. `event_id` is a new UUID when the call sent none. `received_at` is stamped. `occurred_at` missing, or later than `received_at`, becomes `received_at`.
5. The event goes on `catalyst-events` and the answer is `202 { "ok": true, "event_id" }`. If the queue refuses it, `503 queue_unavailable`: send it again with the same `event_id`.

**Send your own `event_id`**, built from the fact (`order_paid:<order id>`). The same `event_id` twice in one product is stored once, and the second call still answers `202`. Without one, a retry of a timed-out call becomes a second event. The same `event_id` in two products is two events.

## `POST /v1/track/batch`

Up to 100 events in one call, each with the fields of `/v1/track`:

```sh
curl -X POST https://<host>/v1/track/batch \
  -H "Authorization: Bearer ck_…" \
  -H "Content-Type: application/json" \
  -d '{"events": [{"event": "order_paid", "user_id": "u_42", "event_id": "order_paid:981"}, {"event": "order_paid", "event_id": "order_paid:982"}]}'
# 202 {"ok":true,"accepted":1,"refused":1,"results":[
#   {"ok":true,"event_id":"order_paid:981"},
#   {"ok":false,"event_id":"order_paid:982","error":{"code":"invalid_body","message":"\"user_id\" must be a string of 1 to 200 characters."}}]}
```

- **Each event is answered by itself**, in the order of the list: a bad one keeps no other out. So read `refused`: the call answers `202` also when every event in it was refused.
- An empty list, more than 100 events, or no list is `400 invalid_body`, and nothing of it is taken. The body is at most 1 MB (`413`), and each event at most 32 KB (`body_too_large` in its own result).
- An event with an `event_id` that was sent before, in this call or an earlier one, is answered `ok` and stored once.
- Events without an `occurred_at` count as having happened in the order of the list, a millisecond apart.
- If the queue refuses some, those have `queue_unavailable` in their result: send them again with the `event_id` it names. If it refuses all, the call answers `503`.
- One call counts once for `INGEST_LIMITER`.

## `POST /v1/identify`

`{ "user_id": "u_42", "traits": { "email": "asha@example.com", "plan": null } }` answers `200 { "ok": true, "user_id" }` after the profile is written. It does not use the queue, so a `track` sent after it finds the address, and the person's page shows it at once.

## `POST /v1/unsubscribe` and `POST /v1/resubscribe`

`{ "user_id": "u_42", "medium": "email" }`: stop or allow messages to a user on one medium. `{ "addresses": ["asha@example.com"], "medium": "email" }` does it for up to 1000 addresses in one call, whoever has them. `"reach": "everything"` stops transactional messages too; without it an unsubscribe is from marketing. See docs/UNSUBSCRIBE.md.

## `POST /v1/merge`

`{ "user_id": "guest_1", "into_user_id": "u_42" }`: the two ids are one person from now on, and later calls with the first are about the second. It cannot be undone and needs a key with full access. See docs/MERGE.md.

## `GET /v1/message-events`

What became of messages in the last 7 days, for a server that missed the posts to its URL. See docs/MESSAGE_EVENTS.md.

## `DELETE /v1/users/:user_id`

Removes a user's profile, events and deliveries. See docs/RETENTION.md.

## Traits

`traits` on `track` and on `identify` merge into the profile key by key at the top level: a key sent replaces the stored value (a nested object is replaced whole), `null` removes the key, keys not sent stay. The merge is one SQL statement, so two writers at once do not lose each other's keys. `track` traits land when the consumer stores the event, a second or so later; queues can deliver out of order, so `identify` is the call that always wins the race.

Every stored event makes sure its user has a profile row, with `{}` when no traits were ever sent.

## Sensitive values

A product may list up to 50 properties and traits, on **Settings**, whose values nobody needs to see: `properties.card_number`, `traits.phone`. Nested keys are dotted as in a condition, and the places of a list may be left out: `properties.items.phone` is the phone of every item. A listed object or list is hidden whole.

- **Shown as `••••`** on every screen and in every agent's tool: events, a person, People, the timeline, the messages, previews, Test, the approval page, the key of a flow's run, and what a condition found. A value that is missing, `null` or `""` stays as it is, so Test still says that it is missing.
- **An address** is the trait its channel kind sends to. With that trait listed, `to_address` of a message and the address that bounced are dots too.
- **Left out of the stored copy** of a message (`deliveries.rendered`), which is filled in a second time with dots. What a provider answers or reports is stored without the listed values of that event and person, as far as they are quoted. When a report comes after those are gone (the event was pruned, or the person's traits were written again since the send), nobody can tell what it quotes, so a fixed sentence is stored in place of the provider's words.
- **It still works.** Conditions, the key of a flow, exit events and the address use the real value. It is in the message that is sent, and in what a webhook channel posts to the customer's server. **Send to me** sends dots: it would be a way to read the value.
- **Not hidden:** user ids and event ids; what a rule or flow itself says, like the `value` a condition asks for, so who passes "is exactly" can be told; copies of messages and provider answers stored before the value was listed. The events and traits themselves are stored as they came, so a value taken off the list shows again.

The code is `src/worker/sensitive.ts`. What shows a property, a trait, a filled-in message or a provider's words asks it (`shown`, `properties`, `traits`, `words`); what decides or sends never does. A new place that shows one belongs in `test/sensitive.test.ts`.

`GET /api/products/:id/sensitive-keys` answers `{ keys }`. `PUT` takes `{ keys, before }`, with `before` the list that was read: `409 list_changed` when it is another one by now. Only a person changes it; an agent reads it in `check_setup`. The log has the names that were added and taken off (docs/CHANGES.md).

## The events consumer

A message for a deleted product is dropped (docs/RETENTION.md). For every other `event` message, one `db.batch()`:

- insert-or-ignore the `events` row on `(product_id, event_id)`;
- upsert the profile and merge `traits` when the event carried any;
- upsert `event_names` from the stored event row: `first_seen_at` is the smallest and `last_seen_at` the largest `received_at`, so a replay changes neither. A real event takes over a name only a sample had (docs/HOME.md, "The sample event").

Every statement is safe to run twice. On an error the message is retried (not acked); after `max_retries` (5, `wrangler.jsonc`) Cloudflare moves it to `catalyst-dlq`. A message that is not a valid `event` is logged and acked. After the store, `processEvent` matches the product's rules and publishes deliveries (docs/RULES.md); an event more than 24 hours old starts no rule.

## What an event did

The consumer also writes `events.outcomes`, a JSON list with one entry per enabled rule on the event's name, in the same batch as the deliveries:

| Entry                                                                          | Means                                                                                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `{ "result": "matched", "rule_id" }`                                           | The rule made a message.                                                                                                    |
| `{ "result": "condition_failed", "rule_id", "path", "op", "found", "needed" }` | The first condition that did not hold. `found` and `needed` are JSON text (`200`, `"200"`); no `found`: there was no value. |
| `{ "result": "matched", "flow_id" }`                                           | The flow started.                                                                                                           |
| `{ "result": "condition_failed", "flow_id", … }`                               | The same for a flow's trigger: it did not start. Also when the event lacks the key of the flow (docs/FLOWS.md).             |
| `{ "result": "already_in_flow", "flow_id" }`                                   | The flow takes a person once at a time, and this one was inside.                                                            |
| `{ "result": "entered_recently", "flow_id" }`                                  | The person entered the flow less than its `no_reentry_seconds` ago (docs/FLOWS.md).                                         |
| `{ "result": "held_out", "flow_id" }`                                          | The flow holds this person out (docs/FLOWS.md, "Holdout and goal").                                                         |
| `{ "result": "too_old" }`                                                      | The whole event: it happened more than 24 hours before it arrived.                                                          |
| `{ "result": "more", "count" }`                                                | This many more did not fit.                                                                                                 |

- Flows (docs/FLOWS.md) add theirs after the rules, in the batch that starts them, and only for the first copy of an event.
- **An empty list** means nothing listened. **`NULL`** means not recorded: the event is older than this column, or is being processed now.
- **At most 4 KB.** `matched` comes first and a value is cut at 100 characters.
- **The same `event_id` again** may add a rule or turn a result to `matched`, never the reverse. A rule that already made a message for the event stays `matched`, also when it no longer listens. The column is written only if nobody changed it since it was read, else it is merged again, so two runs at once keep both results.

The words for each entry are in `src/worker/explain.ts`.

## Dashboard API

All need the session and a product of the session's account (`404` otherwise).

- `GET /api/products/:id/events`: newest first by `received_at` (then `event_id`), 50 a page. Filters `name`, `user_id` (an old id finds the person it was merged into) and `event_id` (exact). `next_before` is the cursor for the next page (`?before=…`), `null` on the last page. Each event has `outcomes` (above, or `null`); an entry with a `rule_id` also has `rule_name` and `delivery` (`{ id, status }`, or `null`), one with a `flow_id` also `flow_name` and `deliveries`, the messages the flow made for this event so far, oldest first. `sample` is `true` for one sent from Home.
- `GET /api/products/:id/event-names`: each name once with `first_seen_at`, `last_seen_at` and `sample` (only a sample event had this name so far), by name.
- `GET /api/products/:id/users/:userId`: `profile` (`traits`, `created_at`, `updated_at`, or `null` for an unknown user), that user's latest 50 `events`, `user_id` (another one when the id was merged into it), `merged` (`user_ids` that were merged into this one, and `moving` while rows of one are still on their way; docs/MERGE.md), `mediums` (those with a per-user address) and `unsubscribed` (`medium`, `source`, `reach`, `by_address`, `created_at`). An unknown user answers `200` with `profile: null` and no events.
- `GET /api/products/:id/users`: last updated first by `updated_at`, 50 a page, with `before` as above. `search` keeps the users whose id starts with it (exact case), and those with exactly that address in a trait a channel kind sends to, however it is written. `address_traits` names those traits. An event without traits does not change `updated_at`.
- `GET /api/products/:id/users/:userId/timeline`: that user's events, messages, steps in flows and unsubscribes together, newest first, 50 a page: `{ type: "event", at, event }`, `{ type: "message", at, delivery }`, `{ type: "flow", at, id, flow_id, flow_name, flow_deleted, key, moment }`, `{ type: "unsubscribe", at, medium, source }`. A `moment` is `{ what: "entered" }`, `{ what: "held_out" }`, `{ what: "waited", seconds }`, `{ what: "checked", asked, held, found }` (the condition in words, and a sentence for each message or medium it asked about) or `{ what: "left", reason }`, with `reason` `null` for who came to the end; a step that sends is only the message, so a page can hold fewer than 50. An unsubscribe that was undone is gone.
- `GET /api/products/:id/users/:userId/flows` and `DELETE …/flows/:flowId`: the flows a person is in, and taking them out of one (docs/FLOWS.md).
- `DELETE /api/products/:id/users/:userId`: removes the user's profile, events and deliveries (docs/RETENTION.md).
- `POST` and `DELETE /api/products/:id/users/:userId/suppressions/:medium`: unsubscribe the user from a medium, with `?reach=marketing` or `everything` (default), or subscribe them again (docs/UNSUBSCRIBE.md). `400 invalid_medium` for a medium no registered kind has. `409 complained` for `marketing` when somebody at their address marked a message as spam.

## Screens

How every screen is built: docs/SCREENS.md.

**Home**: docs/HOME.md.

**Events** (product menu): received time, event name and user id; a row opens a drawer with `event_id`, both times, the properties and **What this event did**: one line per rule and flow, like "Big spender: not sent. properties.total was 200, needs at least 1000.", with a link to the messages, the rule or the flow. With no listener it offers to create a rule for that event. Filter by event name and user id (kept in the URL), **Older** loads the next 50. The list updates every 5 seconds while the tab is visible, its older rows less often (docs/SCREENS.md, "Lists that update by themselves"), and an open drawer stays open. With no events it offers the same one-click **Create key & copy prompt** flow and ready `curl` for this host.

**People** (product menu): every user, last updated first, with a search (kept in the URL) by the start of the user id or a whole address.

**A person** (`/people/<user id>`): reached from People, or by clicking a user id. Traits, the flows they are in now with **Remove from flow**, a switch per medium (on means this person gets messages there; off says when and how they unsubscribed; with `transactional` switched on, a choice of three: gets everything, no marketing, nothing), one timeline of events, messages, steps in flows and unsubscribes, newest first with **Older**, and **Delete this user**. An unknown user id says so instead of an error.

## When it breaks

- **`202` but the event never shows.** The consumer is failing. Check the Worker logs for `queue_event_failed`, and `/health` `queue_events_age_seconds` (the consumer is alive when it stays under two minutes). Messages that failed 5 times are in `catalyst-dlq`.
- **A trait sent with `track` is missing right after `identify`.** Queue order: the `track` traits may be merged after the `identify`. Send traits that must be there with `identify`.
- **`429 rate_limited`.** One key sent over 1000 calls in a minute. Spread the calls or use a second key.
