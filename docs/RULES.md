# Rules, deliveries and the Activity screen

A person writes a rule on the Rules screen: when event E arrives and its conditions hold, send this message on that channel. The events consumer matches each event against the product's rules and writes one **delivery** per match; the sends consumer sends it within seconds. The Activity screen shows every delivery and why it ended as it did.

Stage 9 sends at once and tries once. Waits, "unless", retries and the repair of stuck rows are stage 11; unsubscribes are stage 15.

## Where the code is

| Part                                                                    | File                                                                 |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Tables `rules`, `deliveries`                                            | `src/worker/db/schema.ts`, `migrations/0005_rules_deliveries.sql`    |
| `{{ }}` templates: `parse`, `render`, `preview`                         | `src/worker/template.ts`                                             |
| Conditions                                                              | `src/worker/pipeline/match.ts`                                       |
| A rule's message against its kind's `messageFields`; the 4 KB cap       | `src/worker/pipeline/message.ts`                                     |
| Matching (events consumer steps 2 to 5)                                 | `matchRules` in `src/worker/pipeline/process-event.ts`               |
| The delivery id and the `catalyst-sends` message                        | `src/worker/pipeline/deliveries.ts`                                  |
| The sends consumer: `dispatch(env, deliveryId, now)`                    | `src/worker/pipeline/dispatch.ts`, called from `src/worker/queue.ts` |
| `/api/products/:id/rules…`                                              | `src/worker/api/rules.ts`                                            |
| `/api/products/:id/deliveries…`                                         | `src/worker/api/deliveries.ts`                                       |
| Screens                                                                 | `src/client/pages/Rules.tsx`, `src/client/pages/Activity.tsx`        |
| Limits (100 rules a product, 10 conditions, 10 s send, 4 KB, 50 a page) | `src/worker/limits.ts`                                               |

## A rule

| Field        | What it is                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `name`       | 1 to 100 characters.                                                                                                         |
| `event_name` | The event that starts it, 1 to 100 characters. The editor suggests names from `event-names`; a name not seen yet is allowed. |
| `conditions` | 0 to 10 `{ path, op, value }`, all must hold.                                                                                |
| `channel_id` | A channel of this product that is not removed.                                                                               |
| `message`    | The fields the channel's kind declares in `messageFields`. Required fields must be there; templated fields must parse.       |
| `enabled`    | On or off. New rules are on.                                                                                                 |

`wait_seconds` and `unless_event` exist in the table for stage 11 and are always `0` and `null` until then. A deleted rule keeps its row with `deleted_at` set.

### Conditions

`path` starts with `properties.` (the event's properties) or `traits.` (the user's profile traits, after this event's traits were merged). Nested keys are dotted: `properties.cart.total`.

| `op`                     | Holds when                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `eq`, `neq`              | The value is, or is not, exactly `value`: strings, numbers, booleans. `1` is not `"1"`. |
| `gt`, `gte`, `lt`, `lte` | Both are numbers and the comparison holds. Anything else is false.                      |
| `contains`               | A string contains `value`, or an array has a member equal to `value`.                   |
| `exists`                 | The value is present and not `null`. Takes no `value`.                                  |
| `not_exists`             | The value is missing or `null`. Takes no `value`.                                       |

A missing path is false for every op except `neq` and `not_exists`.

### Templates

A templated field (`templated: 'text'` or `'html'` on the kind's field) takes tags:

- `{{ event.name }}`, `{{ event.properties.<key> }}`, `{{ user.id }}`, `{{ user.traits.<key> }}`, `{{ product.name }}`, `{{ unsubscribe_url }}`
- a default: `{{ user.traits.first_name | default: "there" }}` (double or single quotes)

No logic, no loops, one pass: a value that contains `{{ }}` is put in as it is. In an `html` field every value, defaults included, is HTML-escaped. Objects and arrays are written as JSON. A value that is absent, `null` or `""` is missing: the default is used, and with no default the delivery is skipped with `missing_variable`. `unsubscribe_url` is always missing until stage 15, so give it a default or leave it out.

Saving refuses an unclosed `{{`, a malformed tag, or a variable outside the list above, with the character position. A `list` field renders each value.

## The events consumer

After it stores the event (docs/EVENTS.md), for each `event` message:

1. An event whose `occurred_at` is more than 24 hours before `received_at` stops here: it is stored and listed, and starts no rule.
2. Load the product's enabled, not deleted rules for this event name, and check each rule's conditions against `properties` and the merged traits.
3. For each match, insert-or-ignore a delivery with id `dlv_` + the first 32 hex of SHA-256(`rule_id:event_id`), status `queued`, `lease_until` 10 minutes ahead.
4. Publish `{ "type": "delivery", "id" }` to `catalyst-sends` for every `queued` delivery of this event, including one an earlier run inserted before it failed.

Every step is safe to run twice. The same `event_id` posted twice makes one delivery; a second publish of the same id is let through once by the claim.

## The sends consumer: `dispatch`

1. **Claim**: `queued` to `sending`, `attempts + 1`, `lease_until` 2 minutes ahead, in one conditional `UPDATE … RETURNING`. No row back means another consumer has it or it is finished: nothing happens. So a sends message delivered twice sends once.
2. **Checks**, on the state at this moment; the first that fails ends the delivery `skipped`:
   1. the rule exists, is on and is not deleted, else `rule_off`;
   2. the rule's channel (read now, not when the event arrived) exists, else `channel_removed`;
   3. the kind has a `recipientTrait` and the profile has no value for it, else `no_address` (the trait is in `last_error`);
   4. every templated field renders, else `missing_variable` (the path is in `last_error`).
3. `to_address` and `rendered` (the rendered fields as JSON, longest values cut until it fits 4 KB) are written, then the adapter's `send` is called once with a 10 second timeout. A throw or a timeout is a retryable failure.
4. **Result**: `sent` with `provider_message_id` and `sent_at`; otherwise `failed` with the adapter's sentence in `reason` and its `detail` in `last_error`. In this stage a retryable failure also ends `failed`; stage 11 changes that one branch (`resultUpdate`) into a retry. A result with `channelBroken` also sets the channel to `error` with the reason, in the same batch.

A channel whose stored config no longer opens (`ENCRYPTION_KEY` changed) ends the delivery `failed` and sets the channel to `error`, without calling the adapter.

## Dashboard API

All need the session and a product of the session's account (`404` otherwise).

| Route                                          | Does                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/products/:id/rules`                  | `{ rules: [{ id, name, event_name, conditions, channel_id, channel, message, enabled, created_at, updated_at }] }`, oldest first. `channel` is `{ name, kind }`, or `null` when the channel was removed.                                                                                                                                     |
| `POST /api/products/:id/rules`                 | `{ name, event_name, conditions?, channel_id, message?, enabled? }`. `201 { rule }`.                                                                                                                                                                                                                                                         |
| `GET /api/products/:id/rules/:ruleId`          | `{ rule }`.                                                                                                                                                                                                                                                                                                                                  |
| `PATCH /api/products/:id/rules/:ruleId`        | Any of the fields; the rule is checked again. A rename or turning a rule off needs no channel, so a rule whose channel was removed can still be turned off; turning it on, or a new channel or message, checks the channel and the message.                                                                                                  |
| `DELETE /api/products/:id/rules/:ruleId`       | Sets `deleted_at`. `{ ok: true }`.                                                                                                                                                                                                                                                                                                           |
| `POST /api/products/:id/rules/preview`         | `{ event_name, channel_id, message }`. Renders the message with the latest stored event of that name and its user's profile now: `{ event, user, fields: [{ key, label, value, missing, error }] }`, a missing variable left as its tag and listed in `missing`. `event: null, fields: null` when no such event has arrived.                 |
| `GET /api/products/:id/deliveries`             | Newest first by `created_at`, 50 a page, `next_before` for the next. Filters `status`, `rule_id`, `user_id`. Each item: `id, rule_id, rule_name, event_id, user_id, channel_id, channel_name, channel_kind_label, status, reason, attempts, to_address, rendered, provider_message_id, last_error, due_at, sent_at, created_at, updated_at`. |
| `GET /api/products/:id/deliveries/:deliveryId` | `{ delivery }`.                                                                                                                                                                                                                                                                                                                              |

`GET /api/products/:id/events` also takes `event_id`, which the Activity screen links to.

Errors (`{ error: { code, message } }`):

| Status | Code                                 | When                                                                                                                      |
| ------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_name`, `invalid_event_name` | Empty or too long.                                                                                                        |
| `400`  | `invalid_conditions`                 | More than 10.                                                                                                             |
| `400`  | `invalid_conditions.<index>`         | That condition: a path not under `properties.` or `traits.`, an unknown op, a missing value, a non-number for `gt`…`lte`. |
| `400`  | `invalid_channel_id`                 | No channel, one not in this product or removed, or one whose kind is no longer registered.                                |
| `400`  | `invalid_message.<key>`              | A required field is missing, a value is not allowed, or a template does not parse (with its position).                    |
| `409`  | `rule_limit`                         | The product already has 100 rules.                                                                                        |

## Screens

**Rules** (product menu): each rule with its name, event, number of conditions, channel and On or Off, with Edit, Turn off/on and Delete. With no rules it says what a rule is; with no channel it points to the Channels screen. The editor has the name, the event (suggestions from the events seen), the conditions builder (field, comparison, value and its type: text, number, true or false), the channel, the message fields of that channel's kind (the same form component as the Channels screen), a preview rendered with the latest event of that name that names each variable with no value, and the list of variables. A refused save shows the server's sentence at its field.

**Activity** (product menu): deliveries newest first with time, rule, user, channel, a status label and one sentence for the reason. Filters by status and rule (kept in the URL), **Older** and **Refresh**. A row opens to show the rendered message, the address, the provider's id, the error, the attempts and a link to the event. With no deliveries it says what will appear there.

| `reason`                                                                                               | Sentence                                                                               |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `rule_off`                                                                                             | The rule was turned off or deleted before the message went out.                        |
| `channel_removed`                                                                                      | The channel was removed before the message went out.                                   |
| `unless_event_happened`                                                                                | The user did the rule's "unless" event after this one, so nothing was sent.            |
| `no_address`                                                                                           | This user has no `<trait>` (the trait "`<trait>`" is not set).                         |
| `unsubscribed`                                                                                         | This user unsubscribed from messages of this kind.                                     |
| `missing_variable`                                                                                     | The message uses `{{ <path> }}`, this user has no value for it, and it has no default. |
| `invalid_address`, `provider_rejected`, `provider_unavailable`, `retries_exhausted`, `outcome_unknown` | One sentence each, in `reasonSentence` in `Activity.tsx`.                              |
| anything else                                                                                          | The channel's own sentence, as it is (a failed send).                                  |

## When it breaks

- **An event arrives but no delivery shows.** Check the rule is on, its event name is exactly the event's, its conditions hold for that event (a missing path fails every op but `neq` and `not_exists`), and the event is not more than 24 hours old. Worker logs: `queue_event_failed`.
- **A delivery stays `queued` or `sending`.** The sends consumer failed: Worker logs `queue_delivery_failed`, and `/health` `queue_sends_age_seconds`. A row stuck in `sending` is repaired by the cron from stage 11.
