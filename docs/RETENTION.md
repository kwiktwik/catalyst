# Retention and deletion

Catalyst keeps its own database bounded, and a customer can remove one user or a whole product.

## Where the code is

| Part                                               | File                                                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The nightly prune                                  | `src/worker/pipeline/prune.ts`, called from `src/worker/scheduled.ts`                     |
| The two retention vars, batch size and cap         | `src/worker/limits.ts` (`retention`, `pruneBatchRows`, `pruneRowsPerTable`)               |
| Fewer days for one product                         | `src/worker/services/retention.ts`, `productRetention` in `limits.ts`                     |
| Delete a user                                      | `src/worker/user-data.ts`, called from `ingest/index.ts` (`/v1`) and `services/people.ts` |
| Delete a product, `GET /api/products/:id/settings` | `src/worker/api/products.ts`                                                              |
| Indexes for both                                   | `migrations/0008_deletion.sql`                                                            |
| Screens                                            | `src/client/pages/Settings.tsx`, `src/client/pages/Person.tsx`                            |

## The nightly prune: `prune(env, now, limits)`

The cron `0 3 * * *` (03:00 UTC) removes, in this order:

1. every row of deleted products, then the product itself once no table holds a row of it;
2. messages, events, and flows with their holdouts of each product that keeps them for fewer days (below), by the rules of 3 to 5. Before the rest, because the cap is shared and a person was told how many rows go that night;
3. deliveries in `sent`, `skipped` or `failed` whose `updated_at` is older than `DELIVERY_RETENTION_DAYS`;
4. events whose `received_at` is older than `EVENT_RETENTION_DAYS`, except one that a delivery in `scheduled`, `queued` or `sending` still points to, or that a person inside a flow entered with;
5. runs of flows that finished or ended longer ago than `DELIVERY_RETENTION_DAYS`, and runs whose trigger event is gone, each after its steps, and `flow_holdouts` older than `DELIVERY_RETENTION_DAYS`;
6. the log of changes (docs/CHANGES.md) and approvals (docs/MCP.md), and when people resumed at a provider (`provider_resumes`, docs/UNSUBSCRIBE.md), rows older than `DELIVERY_RETENTION_DAYS`;
7. message events that were stored more than 7 days ago (`message_event_log`, docs/MESSAGE_EVENTS.md);
8. offers of a product to another account that ran out (`product_moves`, docs/ACCOUNTS.md);
9. expired sessions.

It deletes 1000 rows at a time and at most 100,000 rows per table a run. What is left goes the next night. Profiles, event names, unsubscribes, bounced addresses and merges of a live product are never pruned.

At the end it writes `prune_last_run_at` and `prune_last_counts` (JSON, rows per table) to `meta`, and logs `cron_prune`. `/health` `prune_age_seconds` is the age of the last finished run, `null` before the first. The counts are for the whole deployment, so no account sees them: `GET /api/products/:id/settings` answers only when the last run finished (`last_prune.ran_at`).

A new table with a `product_id` must be added to `productTables` in `prune.ts`, or a deleted product keeps its rows there and is never removed. It has no foreign key to `products`, so add it to `looseTables` too: after a rollback, an older Worker removes a product without knowing the table, and the next prune then removes the rows left behind. Such a table needs an index that starts with `product_id`: the prune steps through it from one product to the next and reads only the rows of products that are gone. Without one, it reads the whole table once per product.

The five flow tables (docs/FLOWS.md) are in both lists, and so are the three of message events, `message_caps`, `channel_tries` (what a pace counts, kept for two days), `provider_resumes`, `bounced_addresses`, `user_merges` and `product_moves`. The versions of a live product's flows are kept.

The vars are read by `retention` in `limits.ts`: missing or not a number means 90 (events) and 180 (deliveries), and anything under 31 means 31, so an event always outlives the longest wait (30 days). How to change them: docs/DEPLOY.md.

Once an event and its finished deliveries are gone, the same `event_id` sent again is a new event and can send again.

## Fewer days for one product

A person may set fewer days on **Settings**, "Keep for", for events and for messages: 31 up to the deployment's days, never more. Empty means the deployment's. They are `products.event_days` and `products.message_days`; when the deployment keeps less than a product set, the deployment's days count.

- **Messages** are also who went through a flow, their steps and whom it held out. The log of changes, approvals and `provider_resumes` stay for `DELIVERY_RETENTION_DAYS`.
- An event that a waiting message or a person inside a flow needs stays, as above.
- **31 days is a day longer than anything looks back:** a wait, all waits on a path, "not again for", the goal, the message cap. `test/product-retention.test.ts` fails when one of those limits grows past it.
- **The same `event_id` again** can send again once its message is gone, also while the event itself is still kept. So a product that repeats old events should not keep messages for less time than it repeats them.

Before it is saved, the screen says how many rows the next clean-up removes. `GET /api/products/:id/retention/removes?event_days=&message_days=` counts them: `{ removes: { events, messages, flow_rows }, counted_to, at }`, with `at` the next 03:00 UTC. They are all the rows that go that night, also those that would go anyway. It counts to `pruneRowsPerTable` (100,000) and one more, which is more than one night removes.

`PUT /api/products/:id/retention` takes `{ event_days, message_days, removes }`, with `null` for the deployment's days and `removes` as it was read. When the numbers are others by now it saves nothing and answers `409 count_changed` with the new ones. `GET` answers `{ event_days, message_days, own, most, least }`: what counts, what this product set, and the bounds. Only a person changes it; an agent reads the days in `check_setup`. It is in the log (docs/CHANGES.md).

## Delete a user

```sh
# The key needs full access (docs/ACCOUNTS.md).
curl -X DELETE https://<host>/v1/users/u_42 -H "Authorization: Bearer ck_…"
# 200 {"ok":true,"user_id":"u_42","deleted":{"profiles":1,"events":12,"deliveries":3}}
```

URL-encode the id. It removes the user's profile, events, deliveries, message events not posted yet and those kept to be read again (docs/MESSAGE_EVENTS.md), `provider_resumes` and places in flows (`flow_runs`, `flow_run_steps`, `flow_holdouts`) in this product, in one batch; the answer counts the first three. A delivery that was waiting has no row left, so it is never sent; one already being sent cannot be called back. A second call answers `200` with zeros.

`suppressions` rows stay: a person who unsubscribed is still not messaged if you send them again. So do the addresses in `address_suppressions`, which name no user; `POST /v1/resubscribe` with `addresses` removes them, except complaints. The addresses in `bounced_addresses` stay too, with the provider's words: they still cannot be delivered to. What people changed about the user stays in the log, without the user's id or any detail (docs/CHANGES.md). What agents asked about them stays with its status, without the id, the stored action and its result (docs/MCP.md).

**A person who was merged** (docs/MERGE.md) goes by any id they ever had: deleting the old one or the new one removes everything of both, also rows a merge has not moved yet. The rows of `user_merges` stay, like the unsubscribes, so that an old id still finds those. An event sent for an old id afterwards makes a person with the new id.

A new table with a `user_id` belongs in `removals` in `user-data.ts`, and in docs/MERGE.md.

**Delete this user** on a person's page does the same through `DELETE /api/products/:id/users/:userId`. An event accepted a moment before the call may still be on the queue; when it is stored, the user exists again with that event only.

## Delete a product

**Settings**, then type the product's name. `DELETE /api/products/:id` sets `deleted_at`. From then on:

- it is not in the list, and every `/api/products/:id/…` route answers `404`;
- `/mcp` answers `401` for its agent keys and signed-in agents at once;
- `/v1` answers `401` for its keys, within the 60 seconds an isolate may cache a key (docs/ACCOUNTS.md);
- an event still accepted or queued in that time is dropped by the events consumer;
- a waiting delivery ends `skipped: rule_off` when it is due.

The next prune removes the rows. There is no undo on a screen; until that prune, setting `deleted_at` back to `NULL` in D1 restores the product, without the messages skipped meanwhile.

## When it breaks

- **`prune_age_seconds` is over a day (86,400).** The nightly run did not finish. Look for the failed `0 3 * * *` run in the Worker's logs.
- **`cron_prune` shows 100000 for a table night after night.** More rows arrive than one run removes. Raise `pruneRowsPerTable`; a Worker run may make at most 1000 D1 queries, one per batch.
