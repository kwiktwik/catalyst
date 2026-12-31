# Rules, deliveries and the Messages screen

A person writes a rule in its editor: when event E arrives and its conditions hold, wait W, then send this message on that channel, unless event U happened since. The events consumer matches each event against the product's rules and writes one **delivery** per match; with no wait the sends consumer sends it within seconds, with a wait the every-minute cron hands it over when it is due. A send that fails for a passing reason is tried again on a ladder, and rows stuck by a crash are repaired by the cron. The Messages screen shows every delivery and why it ended as it did.

Waits and retries are rows in `deliveries` with a `due_at`: no delayed queue message, no queue retry of a send, no Workflow or Durable Object alarm. Who may not be messaged: docs/UNSUBSCRIBE.md.

## Where the code is

| Part                                                                        | File                                                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Tables `rules`, `deliveries`                                                | `src/worker/db/schema.ts`, `migrations/0005_rules_deliveries.sql`              |
| `{{ }}` templates: `parse`, `render`, `preview`                             | `src/worker/template.ts`                                                       |
| Conditions                                                                  | `src/worker/pipeline/match.ts`                                                 |
| A rule's message against its kind's `messageFields`; the 4 KB cap           | `src/worker/pipeline/message.ts`                                               |
| Matching (events consumer steps 2 to 5)                                     | `matchRules` in `src/worker/pipeline/process-event.ts`                         |
| The delivery id and the `catalyst-sends` message                            | `src/worker/pipeline/deliveries.ts`                                            |
| The sends consumer: `dispatch(env, deliveryId, now)`                        | `src/worker/pipeline/dispatch.ts`, called from `src/worker/queue.ts`           |
| The cron: `tick(env, now)` (repair, claim due rows); `oldestOverdueSeconds` | `src/worker/pipeline/tick.ts`, called from `src/worker/scheduled.ts`           |
| The message cap: what counts; reading and setting it                        | `src/worker/message-cap.ts`, `src/worker/services/message-caps.ts`             |
| `/api/products/:id/rules…`                                                  | `src/worker/api/rules.ts`                                                      |
| Test, and how many events a rule would match                                | `src/worker/rule-check.ts`                                                     |
| Why a message did or did not go out, in words                               | `src/worker/explain.ts`                                                        |
| `/api/products/:id/deliveries…`                                             | `src/worker/api/deliveries.ts`                                                 |
| One message's drawer                                                        | `src/client/message-drawer.tsx`                                                |
| Checking, saving and deleting a rule, for `/api` and `/mcp`                 | `src/worker/services/rule-writes.ts`                                           |
| Screens: the list, a rule's page, Test, Messages                            | `Rules.tsx`, `Rule.tsx`, `RuleTest.tsx`, `Messages.tsx` in `src/client/pages/` |
| The rule editor and what the rule screens share                             | `src/client/rules/`                                                            |
| Every number on this page: limits, waits, the retry ladder, leases          | `src/worker/limits.ts`                                                         |

## A rule

| Field           | What it is                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | 1 to 100 characters.                                                                                                                                 |
| `event_name`    | The event that starts it, 1 to 100 characters. The editor suggests names from `event-names`; a name not seen yet is allowed.                         |
| `conditions`    | 0 to 10 `{ path, op, value }`, all must hold.                                                                                                        |
| `wait_seconds`  | Whole seconds from 0 (send at once) to 2,592,000 (30 days). Default 0. The editor takes minutes, hours or days.                                      |
| `unless_event`  | One event name, or `null` (default). An empty string is `null`.                                                                                      |
| `channel_id`    | A channel of this product that is not removed.                                                                                                       |
| `message`       | The fields the channel's kind declares in `messageFields`. Required fields must be there; templated fields must parse.                               |
| `retry_hours`   | When to try again after the provider said "not now for this person" (below, "Not now"), or `null` (default).                                         |
| `transactional` | `true` for a transactional message, `false` (default) for marketing. It decides which unsubscribes stop it (docs/UNSUBSCRIBE.md, "Kind of message"). |
| `enabled`       | On or off. On when the API is sent none; the screen creates rules off.                                                                               |
| `paused_at`     | Since when its messages are held (\"Pause\"), or `null`.                                                                                             |
| `tested_at`     | When Test was last run on the rule as it is now, or `null`. Any edit clears it; turning the rule on or off does not.                                 |
| `revision`      | Starts at 1 and goes up with every edit. Send the one you read with an edit, to be told when someone else was faster (docs/CHANGES.md).              |

A deleted rule keeps its row with `deleted_at` set. A rule that became a flow has `retired_at`: it starts nothing, is in no list and cannot be changed, and its waiting deliveries still go out (docs/FLOWS.md, "A rule becomes a flow").

A rule and its channel are read when the delivery fires, not when the event arrived: a rule turned off or deleted during the wait skips its waiting deliveries with `rule_off`, an edited message is the one sent, and a removed channel gives `channel_removed`. A changed `wait_seconds` applies to events that arrive after the change; a waiting delivery keeps its `due_at`.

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

No logic, no loops, one pass: a value that contains `{{ }}` is put in as it is. In an `html` field every value, defaults included, is HTML-escaped. Objects and arrays are written as JSON. A value that is absent, `null` or `""` is missing: the default is used, and with no default the delivery is skipped with `missing_variable`. `unsubscribe_url` is the user's link for the channel's medium (docs/UNSUBSCRIBE.md); it is missing on a channel with no per-user address, such as a webhook.

Saving refuses an unclosed `{{`, a malformed tag, or a variable outside the list above, with the character position. A `list` field renders each value.

## The events consumer

After it stores the event (docs/EVENTS.md), for each `event` message:

1. An event whose `occurred_at` is more than 24 hours before `received_at` stops here: it is stored and listed, and starts no rule.
2. Load the product's enabled rules, neither deleted nor retired, for this event name, and check each rule's conditions against `properties` and the merged traits.
3. For each match, insert-or-ignore a delivery with id `dlv_` + the first 32 hex of SHA-256(`rule_id:event_id`). With no wait: status `queued`, `lease_until` 10 minutes ahead. With a wait: status `scheduled`, `due_at = received_at + wait_seconds * 1000`, and nothing is published.
4. In the same batch as the deliveries, write what each rule did to `events.outcomes` (docs/EVENTS.md, "What an event did").
5. Publish `{ "type": "delivery", "id" }` to `catalyst-sends` for every `queued` delivery of this event, including one an earlier run inserted before it failed.

Every step is safe to run twice. The same `event_id` posted twice makes one delivery; a second publish of the same id is let through once by the claim.

## The sends consumer: `dispatch`

1. **Claim**: `queued` to `sending`, `attempts + 1`, `lease_until` 2 minutes ahead, in one conditional `UPDATE … RETURNING`. No row back means another consumer has it or it is finished: nothing happens. So a sends message delivered twice sends once.
2. **Checks**, on the state at this moment; the first that fails ends the delivery `skipped`:
   1. the rule exists, is on and is not deleted, and neither is its product, else `rule_off`;
   2. the rule's channel (read now, not when the event arrived) exists, else `channel_removed`;
   3. the rule has an `unless_event` and this user has an event of that name whose `occurred_at` is later than the triggering event's, else `unless_event_happened` (the event name is in `last_error`). It is read now from `events`; nothing is cancelled when the other event arrives, so the order the two arrive in does not matter. The same event before the trigger, or from another user, does not stop it;
   4. the kind has a `recipientTrait` and the profile has no value for it, else `no_address` (the trait is in `last_error`);
   5. the address has not bounced for good, else `address_bounced`, also for a transactional message (docs/UNSUBSCRIBE.md, "Bounced addresses"); and neither the user nor the address has unsubscribed from the kind's `medium`, for a transactional message from everything there, else `unsubscribed` (the medium is in `last_error`; docs/UNSUBSCRIBE.md). Only for a kind with a `recipientTrait`;
   6. every templated field renders, else `missing_variable` (the path is in `last_error`);
   7. the person is under the product's message cap, else `frequency_cap` (the medium is in `last_error`; below, "Message cap"). Not for a transactional message. This one is part of the write of step 3.

   8. a place is left in the channel's pace, when it has one, else the message waits in the line and the attempt is given back (docs/CHANNELS.md, "Pace"). Part of the same write.

   The message of a paused rule or flow is held before any of these ("Pause"). A flow's message is also held outside its allowed hours, after its run was looked at (docs/FLOWS.md, "Allowed hours").

3. `to_address` and `rendered` (the rendered fields as JSON, with dots for sensitive values (docs/EVENTS.md), longest values cut until it fits 4 KB) are written, then the adapter's `send` is called once with a 10 second timeout. A throw or a timeout is a retryable failure.
4. **Result** (`resultUpdate`):
   - success: `sent` with `provider_message_id` and `sent_at`;
   - not retryable: `failed` with the adapter's sentence in `reason` and its `detail` in `last_error`;
   - retryable, after attempt 1 to 5: back to `scheduled` with `due_at = now + [1 min, 5 min, 30 min, 2 h, 6 h][attempts - 1]` and the adapter's sentence (and detail, in brackets) in `last_error`;
   - retryable, after attempt 6: `failed` with `retries_exhausted` and the last error in `last_error`. No delivery makes a seventh attempt, except that each slow try below has six of its own;
   - "not now for this person", with a slow ladder: the next section.

   A result with `channelBroken` also sets the channel to `error` with the reason, in the same batch.

   A result with `bounced` (the provider named the bounce in its answer) stops the address, as a report of one does (docs/UNSUBSCRIBE.md, "Bounced addresses").

A channel whose stored config no longer opens (`ENCRYPTION_KEY` changed) ends the delivery `failed` and sets the channel to `error`, without calling the adapter.

### Not now

Some providers hold a message back from one person who got many lately, and may take it some hours later (WhatsApp code `131049`). The quick ladder is of no use for that: it ends after 8.6 hours. A message can have a slow one, `retry_hours` on a rule or on a flow's message step: up to 10 whole numbers from 1 to 72 that go up, like `[3, 6, 12, 24, 72]`. Without it such a message fails, as every refused one does.

- The hours count from the message's **first try** (`deliveries.first_tried_at`), not from the one before. A time that has passed when the answer comes is not made up for: the next one after it counts.
- The provider may say it in its answer or in a later receipt, when the row is already `sent`. Both go through `notNow` in `pipeline/not-now.ts`: back to `scheduled`, `not_now + 1`, `attempts` and `sent_at` cleared. When no hour is left the message ends `failed` with the provider's words.
- Each try is a whole `dispatch`, so the rule or the flow, exit events, "unless" and the unsubscribe are looked at again, and the message is rendered again.
- The ladder is the one the message had at its last try. An edit counts from the next try on.
- Only a kind that says so in `saysNotNow` (docs/CHANNELS.md) shows the input.

### Message cap

A product can have a cap per medium: at most N messages for one person in D days, all rules and flows together. No cap by default. A message over it is `skipped` with `frequency_cap` and is not sent later.

- **Where**: **Settings → Message cap**, 1 to 100 messages in 1 to 30 days. `GET /api/products/:id/message-caps` lists every medium with its `cap` or `null`; `PUT …/message-caps/:medium` takes `{ messages, days }` and `DELETE` removes it. Each leaves a row in the log (docs/CHANGES.md). An agent sees the caps in `check_setup`; only a person sets them.
- **A person is the address the message goes to** on that medium, in the one spelling an unsubscribe of it uses (docs/UNSUBSCRIBE.md). Two user ids with one phone share the cap; someone who changes their phone starts again. Messages of a user id that was merged into theirs count whatever address they went to (docs/MERGE.md). Only a kind with no address of its own, like a webhook, counts by user id.
- **D days** are the last D times 24 hours, not calendar days.
- **What counts**: a message that went out (`sent`), is going out (`sending`), or may have (`outcome_unknown`), from its last try. One that failed, was skipped or waits for another try does not, so a retry is checked again and may be skipped.
- **The last place goes to one message.** The check and the note that this message counts are one `UPDATE`, so two that fall due at the same moment cannot both take it.
- `deliveries.counted_on` (the medium), `counted_at` and `counted_to` (the address) are written at every try, cap or not, so a cap set today knows the days before. Messages from before there was a cap have none and do not count. Those from before `counted_to` count for their user id, until they are older than the cap's days. This is not behind a switch; a product with no cap sees no change.
- **A flow can be left out** with `not_counted` (docs/FLOWS.md): its messages do not count and are not stopped. A rule cannot; convert it to a flow.
- **Transactional messages** do not count and are not stopped (docs/UNSUBSCRIBE.md, "Kind of message").
- "Send test" and "Send to me" neither count nor are stopped.

### A batch of sends

The queue hands the consumer up to 10 messages at once (`handleQueue` in `src/worker/queue.ts`):

- **Deliveries go out side by side**, at most 5 at a time (`limits.sendsAtOnce`), so a provider call that hangs until its timeout holds up no one else while another place is free. When all 5 hang, the rest wait for the first to end. A Worker may have 6 connections waiting for an answer, and a request that waits for its turn uses up its own timeout, so keep the limit under 6.
- **Those of one person go one after the other**, in the order of the batch. One read per batch says whose each delivery is. If it fails, the whole batch goes one at a time. The queue itself promises no order between batches.
- **Each has its own ack or retry.** The claim and the message cap are single conditional writes, so neither depends on what else is going out.
- **The rest of the batch keeps its order.** Pings and receipts come before the deliveries, message events (docs/MESSAGE_EVENTS.md) after them.

A batch of `catalyst-events` is handled one message at a time, in order.

### Pause

A rule that is on, or a flow that is on or finishing, can be paused. It is not off: events still start it, waits still run, and people still enter a flow and go on through it. Only its messages stand still.

- **Where**: the rule's or the flow's page and the `⋯` of a rule in the list. `POST /api/products/:id/rules/:ruleId/pause` and `…/resume`, and the same under `/flows/:flowId`. An agent pauses at once, and asks a person to resume (docs/MCP.md). `paused_at` says since when.
- **While it is paused** a message whose time comes is held: not sent, not skipped, and that was no attempt. It has `waits_for: "pause"` and no `due_at`, so `/health` does not call it overdue, and Home does not report it. A flow's allowed hours come first: a message that falls due at night is held from the morning on.
- **Resume** sends at once what is at most 24 hours late (`limits.flowLateMs`), counted from when it was due. The rest ends as `held_too_long`, with `pause` as its detail. What waited for the pace of its channel (docs/CHANNELS.md) when the pause began counts from the pause.
- **Every check runs on the way out**: an unsubscribe, an "unless" or exit event, a removed address, allowed hours, the message cap, the pace. So what happened during the pause still stops a message.
- A condition of a flow that asks whether a message went out finds a held one not sent, and it is then `replaced`, as any message that waits.
- It changes no `revision`, so it is never refused and clears no Test. The log has `paused` and `resumed` (docs/CHANGES.md).
- Turned off or deleted, what it held ends as `rule_off` or `flow_off`, and it is not paused any more. A flow told to let people finish stays paused, and finishes after it is resumed. Publishing keeps the pause, and a rule that becomes a flow gives it on.

The code is `src/worker/pipeline/pause.ts`. The time a message was due is kept in `paused_from`. A Worker from before this does not know the pause and sends what falls due; it leaves alone what is held already.

## The cron: `tick(env, now)`

The every-minute cron (`* * * * *`) writes its heartbeat, pings both queues, then runs `tick` with the same `now`:

1. **Repair**, one batch:
   - a `queued` row whose `lease_until` has passed was never attempted: back to `scheduled`, `due_at = now`;
   - a `sending` row whose `lease_until` has passed may have reached the provider. When its channel's kind is `idempotent` (the provider dedupes on the delivery id; `webhook` is) it goes back to `scheduled`, `due_at = now`, or ends `failed: retries_exhausted` when it already used all 6 attempts. For any other kind, or a kind no file registers any more, it ends `failed: outcome_unknown`: Catalyst prefers one missed message to a duplicate.
2. **The pace** (`tickPace`; docs/CHANNELS.md, "Pace"): on a channel with one, what is due goes in its line, what waited 72 hours ends, and as many go to `catalyst-sends` as there are places. One read when no channel has a pace.
3. **Claim due rows**: `status = 'scheduled' AND due_at <= now`, transactional messages first and then the others, each oldest `due_at` first, pages of 100, at most 1000 a tick for rules and as many for flows. The runs of flows that come to a transactional message next go before the others in the same way. Each page is one conditional `UPDATE … RETURNING` to `queued` with a 10 minute lease, then one `sendBatch` to `catalyst-sends`. Only rows the update returned are published, so two ticks at once never publish the same row, and a row published twice is still sent once by the claim in `dispatch`. If a `sendBatch` fails the rows stay `queued` and step 1 picks them up once their lease runs out.

Messages of flows are claimed after those of rules, with a 1000 of their own, and keep their `due_at` in a repair (docs/FLOWS.md). A tick that changed anything logs `cron_tick` with `requeued`, `retried`, `ended`, `published` and `runs`. Locally the cron does not fire by itself: `curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"` (docs/DEPLOY.md).

`/health` `oldest_overdue_seconds` is the age of the oldest `scheduled` row whose `due_at` has passed, `0` when there is none. With the cron running it stays under a minute; when ticks stop it grows.

## Dashboard API

All need the session and a product of the session's account (`404` otherwise).

| Route                                                    | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/products/:id/rules`                            | `{ rules: [{ id, name, event_name, conditions, wait_seconds, unless_event, channel_id, channel, message, retry_hours, transactional, enabled, paused_at, tested_at, created_at, updated_at, revision, last_change }] }`, oldest first. `last_change` is `{ by: { type, name }, at }`, or `null` when the log does not have it. `channel` is `{ name, kind }`, or `null` when the channel was removed.                                                                                                                                                                              |
| `POST /api/products/:id/rules`                           | `{ name, event_name, conditions?, wait_seconds?, unless_event?, channel_id, message?, retry_hours?, transactional?, enabled? }`. `201 { rule, warning }`; `warning` is a sentence when the provider's template could not be checked, else `null`. PATCH answers it too.                                                                                                                                                                                                                                                                                                            |
| `GET /api/products/:id/rules/:ruleId`                    | `{ rule, flow }`. `flow` is `{ id, name, took_over }` for a rule converted to a flow, else `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PATCH /api/products/:id/rules/:ruleId`                  | Any of the fields, and `revision`; the rule is checked again. A rename or turning a rule off needs no channel, so a rule whose channel was removed can still be turned off; turning it on, or a new channel or message, checks the channel and the message.                                                                                                                                                                                                                                                                                                                        |
| `DELETE /api/products/:id/rules/:ruleId`                 | Sets `deleted_at`. `{ ok: true }`. Takes `?revision=`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/products/:id/rules/:ruleId/pause`, `…/resume` | Holds its messages, or lets them go on (\"Pause\"). `{ rule }`. A second call changes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/products/:id/rules/preview`                   | `{ event_name, channel_id, message }`. Renders the message with the latest stored event of that name and its user's profile now: `{ event, user, fields: [{ key, label, value, missing, error }] }`, a missing variable left as its tag and listed in `missing`. `event: null, fields: null` when no such event has arrived.                                                                                                                                                                                                                                                       |
| `POST /api/products/:id/rules/:ruleId/test`              | `{ event_id }`, a stored event of the rule's name (else `400 invalid_event_id`). What the saved rule would do with it now: `{ event, user, fields, stops, note, tested_at }`, `fields` as in preview, and `stops: [{ code, sentence, fix }]`, everything that would stop the message, empty when it would send. `note` says that a transactional message goes out although the person unsubscribed from marketing, else `null`. See "Test".                                                                                                                                        |
| `GET /api/products/:id/rules/:ruleId/reach`              | `{ event_name, arrived, tried, matched }`: events of the rule's name in the last 7 days, the latest ones tried (at most 500), and how many of those match. Sample events are left out.                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/products/:id/deliveries`                       | Newest first by `created_at`, 50 a page, `next_before` for the next. Filters `status`, `rule_id` (of a rule or a flow), `user_id`, `transactional` (`true` or `false`), and `from` (included) and `to` (not included): ISO 8601 times on `created_at`. Each item: `id, rule_id, rule_name, rule_deleted, flow_id, flow_step_id, event_id, user_id, channel_id, channel_name, channel_removed, channel_kind_label, status, reason, attempts, to_address, transactional, rendered, provider_message_id, last_error, due_at, sent_at, delivered_at, read_at, created_at, updated_at`. |
| `GET /api/products/:id/deliveries/:deliveryId`           | `{ delivery, steps }`. `steps` is what happened, oldest first: `[{ at, text }]`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

`GET /api/products/:id/events` also takes `event_id`, which the Messages screen links to.

Errors (`{ error: { code, message } }`):

| Status | Code                                 | When                                                                                                                                                                                                                                      |
| ------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_name`, `invalid_event_name` | Empty or too long.                                                                                                                                                                                                                        |
| `400`  | `invalid_conditions`                 | More than 10.                                                                                                                                                                                                                             |
| `400`  | `invalid_wait_seconds`               | Not a whole number of seconds, below 0, or over 30 days ("A wait is at most 30 days. Choose 30 days or less.").                                                                                                                           |
| `400`  | `invalid_retry_hours`                | Not a list of at most 10 whole numbers from 1 to 72 that go up.                                                                                                                                                                           |
| `400`  | `invalid_unless_event`               | Not a string, or over 100 characters.                                                                                                                                                                                                     |
| `400`  | `invalid_conditions.<index>`         | That condition: a path not under `properties.` or `traits.`, an unknown op, a missing value, a non-number for `gt`…`lte`.                                                                                                                 |
| `400`  | `invalid_channel_id`                 | No channel, one not in this product or removed, or one whose kind is no longer registered.                                                                                                                                                |
| `400`  | `invalid_message.<key>`              | A required field is missing, a value is not allowed, or a template does not parse (with its position). For a kind with provider templates also `invalid_message.<key>.<index>`: the message does not fit the template (docs/CHANNELS.md). |
| `409`  | `changed`                            | Edited or deleted with a `revision` that is no longer the stored one. The answer says who changed it and when (docs/CHANGES.md).                                                                                                          |
| `409`  | `rule_limit`                         | The product already has 100 rules.                                                                                                                                                                                                        |
| `409`  | `rule_off`                           | Pause: the rule is off.                                                                                                                                                                                                                   |
| `409`  | `rule_converted`                     | A flow took this rule over. The error has its `flow_id`.                                                                                                                                                                                  |
| `409`  | `rule_unreadable`                    | Convert: the rule's stored conditions cannot be read.                                                                                                                                                                                     |

## Screens

**Flows** (product menu; docs/FLOWS.md, "The list") has the rules among the flows, and `/rules` leads there. With flows switched off the menu has **Rules**, with the rules alone. Each rule is shown with its name, event, number of conditions, channel, wait ("at once", "after 2 hours"), "unless" event and On or Off, with Edit, and behind `⋯` Copy for agent (the block of docs/MCP.md with the identify and track calls that rule needs; shown once the rule's channel kind has loaded), Turn off/on, Test, Convert to flow and Delete. With no rules it says what a rule is; with no channel it points to the Channels screen.

**A rule's page** (`/rules/new`, `/rules/<rule id>`): the editor. A new rule is created off, and its page then offers **Turn on**. A rule that is off is turned on once its changes are saved, so what goes live is what is on the screen. Saving a rule that is on says **Save and apply now**. Leaving with unsaved changes asks first (docs/SCREENS.md). The editor has the name, the event (suggestions from the events seen), the conditions builder (field, comparison, value and its type: text, number, true or false), the wait (a number and minutes, hours or days), the "unless" event (the same suggestions as the trigger), the channel, the message fields of that channel's kind (the same form component as the Channels screen), a preview rendered with the latest event of that name that names each variable with no value, and the list of variables. A refused save shows the server's sentence at its field.

For a channel with provider templates the message is a picker with one input per value and a preview of the whole message. A rule that is on whose template was paused, rejected or changed says "This rule's messages will fail" and why. A list that cannot be read says what is wrong and what to do.

**Messages** (product menu): deliveries newest first with person, the message's first line, rule or flow, status with one sentence for the reason, and time. A sent one reads Delivered, Read or Bounced once the provider reports it (docs/CHANNELS.md, "Provider callbacks"), and until then "Accepted by the provider, no delivery report". A waiting delivery says "Scheduled for <time>"; a retrying one says "Retrying at <time>, attempt N of 6" with the last error. Filters by person (the whole user id), status, rule and dates apply as they are chosen and are kept in the URL; a date is a day where the reader is. The list updates every 5 seconds while the tab is visible, its older rows less often (docs/SCREENS.md, "Lists that update by themselves"). With no deliveries it says what will appear there.

**A message** (`/messages/<delivery id>`): the list with that message's drawer open, so it has a link that survives a reload. It shows why, the one fix with a link to where it is made, what happened step by step, the rendered message, the address, the provider's id, the error, the attempts and a link to the event.

**Test** (`/rules/<rule id>/test`, from the rule's page, its `⋯` and Home): choose one of the latest events of the rule's name, and see the message for that person and what would stop it.

**Turning a rule on**, wherever it is done, first asks, and says how often its event arrived in the last 7 days and how many of the latest 500 would match. For a transactional message it also says that an unsubscribe from marketing will not stop it; so does saving a rule that is on when its message becomes transactional.

### Test

`tryRule` in `src/worker/rule-check.ts` reads what a send reads (the rule, its channel, the person's traits and unsubscribes, the "unless" event) and makes the same checks, but goes on after the first that fails, so a person sees all of them: a removed channel, an event too old to start a rule, each condition that does not hold, the "unless" event, no address, an address that bounced, unsubscribed, each variable without a value, the message cap. When the person unsubscribed from marketing and the message is transactional, it says "would still send". It calls no provider, makes no delivery and publishes nothing. The one thing it stores is `rules.tested_at`. A new check in `dispatch` belongs in `tryRule` too. Sensitive values (docs/EVENTS.md) are dots in what it shows, and count in the checks as they are.

### Reasons and fixes

Every sentence and its fix are in `src/worker/explain.ts`, the one place: screens and anything else that explains a message read them there. A code that is not in its `reasons` fails `test/explain.test.ts`, so add a new code there first. A `reason` that is not a code is a sentence already, the channel's own or one of `failures` in the same file, and is shown as it is.

| `reason`                                                                                             | Written when                                                                                                            | The fix opens |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------- |
| `rule_off`                                                                                           | The rule is off or deleted                                                                                              | the rule      |
| `channel_removed`                                                                                    | The rule's channel was removed                                                                                          | the rule      |
| `unless_event_happened`                                                                              | The user did the "unless" event since                                                                                   | the rule      |
| `no_address`                                                                                         | The user has no value for the kind's trait                                                                              | the person    |
| `address_bounced`                                                                                    | An earlier message to the address bounced for good                                                                      | the person    |
| `unsubscribed`                                                                                       | The person unsubscribed from the medium                                                                                 | the person    |
| `missing_variable`                                                                                   | A variable has no value and no default                                                                                  | the rule      |
| `frequency_cap`                                                                                      | The person already got as many messages as the product's cap allows                                                     | Settings      |
| `invalid_address`                                                                                    | The provider says the address is not valid                                                                              | the person    |
| `bounced`                                                                                            | The address bounced for good: a report said so (docs/CHANNELS.md, "Provider callbacks"), or the answer to the send      | the person    |
| `provider_rejected`                                                                                  | The provider refused the message (no built-in kind writes it)                                                           | the rule      |
| `provider_unavailable`                                                                               | The provider could not be reached (no built-in kind writes it)                                                          | the channel   |
| `retries_exhausted`                                                                                  | The sixth attempt failed                                                                                                | the channel   |
| `outcome_unknown`                                                                                    | A send was cut off, and the kind cannot tell a repeat from a new message                                                | the person    |
| `replaced`                                                                                           | Only on a flow's message: a condition found that it had not gone out, and the person went the other way (docs/FLOWS.md) | the person    |
| `exit_event_happened`, `flow_off`, `held_too_long`, `merged`, `removed_from_flow`, `version_stopped` | Only on a flow's message, or on one of a rule that a flow took over (docs/FLOWS.md)                                     | the person    |
| `held_too_long` with `pace` in `last_error`                                                          | The message waited 72 hours for the channel's pace (docs/CHANNELS.md)                                                   | the channel   |
| `held_too_long` with `pause` in `last_error`                                                         | It was held by a pause and more than 24 hours late on resume (\"Pause\")                                                | the person    |
| anything else                                                                                        | The provider's own answer                                                                                               | the channel   |

A fix never points at something that is gone: a removed channel's fix opens the rule, and a deleted rule's fix offers a new one.

## When it breaks

- **An event arrives but no delivery shows.** Open the event on Events: "What this event did" names the rule and the condition. If it says "Not recorded", check the rule is on, its event name is exactly the event's, its conditions hold for that event (a missing path fails every op but `neq` and `not_exists`), and the event is not more than 24 hours old. Worker logs: `queue_event_failed`.
- **A delivery stays `queued` or `sending`.** The sends consumer failed: Worker logs `queue_delivery_failed`, and `/health` `queue_sends_age_seconds`. The cron repairs it once its lease runs out (10 minutes `queued`, 2 minutes `sending`).
- **A delivery stays `scheduled` after its time.** The message says what it waits for: allowed hours, a pause, or the channel's pace. Otherwise the cron is not running or not keeping up: `/health` `cron_age_seconds` and `oldest_overdue_seconds` (both should stay under a minute or two). Worker logs `cron_tick` show what each tick did.
