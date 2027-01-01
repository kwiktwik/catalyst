# Changes: the log, and two people on one rule

Every write a person makes on a screen, or an agent over `/mcp`, leaves one row in `changes`: who, what and when. And a save made from an old copy of a rule or channel is refused, so two people never overwrite each other without knowing.

## Where the code is

| Part                                                               | File                                                                                                                                                                                            |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordChange`, `lastChanges`, `listChanges`, the `409 changed`    | `src/worker/services/changes.ts`                                                                                                                                                                |
| The writes that use them                                           | `rule-writes.ts`, `flows.ts`, `flow-people.ts`, `channel-writes.ts`, `write-keys.ts`, `people.ts`, `products.ts`, `agent-keys.ts` in `src/worker/services/`; `products.ts` in `src/worker/api/` |
| `changes`, `rules.revision`, `channels.revision`                   | `migrations/0013_changes.sql`                                                                                                                                                                   |
| `GET /api/products/:id/changes`                                    | `src/worker/api/changes.ts`                                                                                                                                                                     |
| "Last changed by", "Recent changes", "Load theirs" and "Keep mine" | `src/client/changes.tsx`                                                                                                                                                                        |
| Tests                                                              | `test/changes.test.ts`, `test/e2e/conflict.spec.ts`                                                                                                                                             |

## Revisions

A rule, a channel and a flow have a `revision` (a flow's column is `draft_revision`). It starts at 1 and goes up by one with every edit, on and off included. It does not move when a save changes nothing, when a rule is tested, or when a send or a test message sets a channel's `status`.

Send the revision you read with an edit: `revision` in the body of a `PATCH`, `?revision=3` on a `DELETE`. When it is not the stored one, nothing is saved:

```json
{
  "error": {
    "code": "changed",
    "message": "asha@example.com changed this rule at 2026-12-24T09:00:00.000Z, after you read it. Read it again before you change it.",
    "revision": 4,
    "changed_at": "2026-12-24T09:00:00.000Z",
    "changed_by": { "type": "person", "name": "asha@example.com" }
  }
}
```

`changed_by` is `null` when the log does not have the change. To save over it, send the same edit with the `revision` of the answer. A call without a revision is saved whatever happened since.

The revision is checked before anything else, and again in the `UPDATE` itself, so of two saves at once one is refused.

On the screens an editor keeps the revision its form was filled in from:

- Refused, it keeps what was typed and offers **Load theirs** (reads the rule again into the form) and **Keep mine** (saves the form over theirs).
- With nothing typed, it shows the newer rule by itself.
- Turn on, Turn off, Delete and Remove ask first: **Load theirs**, or "Delete anyway".

## The log

| Column                     | What it holds                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actor_type`, `actor_id`   | `person` and the account's id, or `agent` and the agent's id in `agent_keys`. The email or the key's name is looked up when the log is read.                                                                                                                                                                                                                              |
| `action`                   | `created`, `edited`, `turned_on`, `turned_off`, `deleted`, `revoked`, `unsubscribed`, `resubscribed`, `removed`, `allowed`, `paused`, `resumed`, `merged`, `offered`, `offer_cancelled`, `offer_declined`, `moved`                                                                                                                                                        |
| `target_type`, `target_id` | `product`, `rule`, `flow`, `channel`, `write_key`, `agent_key` or `user`. For a user the id is only in `user_id`.                                                                                                                                                                                                                                                         |
| `user_id`                  | The customer's user the write is about, else `null`.                                                                                                                                                                                                                                                                                                                      |
| `details`                  | JSON: the `name`, the `fields` that were edited, the `medium`, the `reach` of an unsubscribe, `transactional`, the names `added` to and `removed` from the sensitive values, `event_days` and `message_days`, and `asked_by`, the agent's name when a person approved its request (docs/MCP.md). Never a value of a person, a message text, a channel's setting or a key. |

- Publishing a flow is `turned_on`, or `edited` with the field `published version` when it was on already (docs/FLOWS.md). A rule that a flow takes over with that has no row of its own.
- Turning on a rule or publishing a flow with transactional messages (docs/UNSUBSCRIBE.md, "Kind of message"), or marking the message of a rule that is on, has their number in `transactional`.
- Setting or removing the URL for message events (docs/MESSAGE_EVENTS.md) is `edited` on the product with the field `message_events`, without the URL.
- Setting or removing a message cap (docs/RULES.md) is `edited` on the product with the field `message_cap` and the medium.
- The list of sensitive values (docs/EVENTS.md) is `edited` on the product with the field `sensitive_keys` and the names, never a value. How long data is kept (docs/RETENTION.md) is `edited` with the field `retention` and the days from then on.
- "Allow this address again" is `allowed` on the user, with the medium (docs/UNSUBSCRIBE.md, "Bounced addresses").
- "Remove from flow" is `removed` on the user, with the flow's name in `details`.
- "Merge into another person…" is `merged` on the person who stays, with the old id as `merged_user_id` in `details` (docs/MERGE.md). Deleting them clears it.
- Moving a product to another account (docs/ACCOUNTS.md) is `offered`, then `offer_cancelled`, `offer_declined` or `moved`, on the product, with both emails as `from` and `to`. `moved` and `offer_declined` are by the other person. An offer that runs out has no row.
- "You" on a screen is the reader: the row's `actor_id` gives an email, and the screen compares it with the email of the session. So after a move, what the old owner did has the old owner's email.
- The row is written in the same D1 batch as the write, right after it, and only when that write changed a row (`changes() > 0`). A refused write or a second revoke leaves none.
- Not in the log: calls of the customer's own app on `/v1`, unsubscribe links and replies, sample events, Test, and test messages. They change no set-up, or no person or agent made them.
- Deleting a user, on the screen or through `/v1`, keeps the rows about them and clears `user_id` and `details`. The delete itself is logged without saying who was deleted.
- The nightly prune removes rows older than `DELIVERY_RETENTION_DAYS`, and those of a deleted product (docs/RETENTION.md).

`GET /api/products/:id/changes` answers `{ changes: [{ id, by, action, target, target_id, user_id, details, at }], next_before }`, newest first, 50 a page.

## Add a write

1. Write the function in `src/worker/services/`. It takes `(env, productId, actor, …)` and throws a `Refusal`; the route passes `actorOf(c)`.
2. Put `recordChange` right after the write in one `db.batch`. `details` may name what changed, never the value a person, a message or a channel has.
3. Add a line to "every write leaves exactly one row" in `test/changes.test.ts`.

A new kind of target or action goes in `schema.ts`, and its words in `src/client/changes.tsx`.
