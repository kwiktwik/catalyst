# Flows

A flow takes one person through several steps after an event: wait, message, condition, end. **It is not finished.** Today a flow is a draft that can be edited, checked and tested over the session API. Nothing publishes or runs one, no screen shows one, and every route here answers `404` unless the var `PREVIEW_FEATURES` contains `flows` (docs/DEPLOY.md). Rules (docs/RULES.md) are not touched by any of it.

## Where the code is

| Part                                                    | File                                                                                |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| What a flow is; `readDraft`, what a save refuses        | `src/worker/flows/definition.ts`                                                    |
| `checkFlow`, the full check                             | `src/worker/flows/check.ts`                                                         |
| `tryFlow`, the walk of Test                             | `src/worker/flows/try.ts`                                                           |
| List, read, create, edit, check, test, delete           | `src/worker/services/flows.ts`                                                      |
| Routes                                                  | `src/worker/api/flows.ts`                                                           |
| The switch                                              | `src/worker/preview.ts`                                                             |
| Limits                                                  | `src/worker/limits.ts`                                                              |
| `flows`, `flow_versions`, `flow_runs`, `flow_run_steps` | `src/worker/db/schema.ts`, `migrations/0015_flows.sql`                              |
| Tests                                                   | `test/flow-drafts.test.ts`, `test/flow-test.test.ts`, `test/flow-retention.test.ts` |

## The definition

```json
{
  "trigger": {
    "event": "cart_abandoned",
    "conditions": [
      { "path": "properties.cart_value", "op": "gte", "value": 500 }
    ]
  },
  "entry": "once_at_a_time",
  "exit_events": ["order_paid"],
  "steps": [
    { "id": "s1", "type": "wait", "seconds": 3600 },
    {
      "id": "s2",
      "type": "message",
      "channel_id": "ch_…",
      "message": { "text": "Still thinking?" }
    },
    {
      "id": "s3",
      "type": "condition",
      "all": [{ "event": "app_opened", "op": "not_happened" }],
      "yes": [
        {
          "id": "s4",
          "type": "message",
          "channel_id": "ch_…",
          "message": { "text": "Last call" }
        }
      ],
      "no": [{ "id": "s5", "type": "end" }]
    }
  ]
}
```

- After a condition both sides go on with the next step of the outer list, unless they reached an `end`, which ends the whole flow. There are no loops and no jumps.
- Everything in `all` must hold. An entry is `{ path, op, value }` on the trigger event's properties or the person's traits now, exactly as in a rule (docs/RULES.md), or `{ event, op }` with `happened` or `not_happened`: whether the person did that event since entering.
- "Since entering" and exit events compare `occurred_at` with the `occurred_at` of the trigger event, as a rule's "unless" does. An older event that arrives late does not count.
- `entry` is `once_at_a_time` (the default) or `every_time`, how rules behave.
- `message` holds the message fields of the channel's kind (docs/CHANNELS.md).

## Saving and checking are two things

**A save allows gaps.** A missing event, wait, channel, message or condition is stored as it is, and so is a flow over its limits. Refused, with nothing stored:

- `invalid_draft`: a value of the wrong type, a step without an id (1 to 50 letters, digits, `_`, `-`) or of an unknown type, steps nested more than 20 deep, or more than 256 KB. The answer has `step_id` when it is about one step.
- `repeated_step_id`: two steps with one id, wherever they are. A message's id will come from its step's id.

Keys a flow does not have are left out of what is stored.

**The check finds the rest, all at once.** `GET …/flows/:flowId/check` answers:

```json
{
  "problems": [
    { "step_id": "s2", "field": "channel_id", "message": "Choose a channel." }
  ],
  "warnings": [],
  "revision": 3
}
```

`step_id` is `null` for the trigger and the exit events. No problems means a whole flow. A message is also held against the provider's template, for a kind that lists them; when the provider cannot be asked, that is a warning.

| Limit                                                    | Value                                             |
| -------------------------------------------------------- | ------------------------------------------------- |
| Flows in a product (refused on create: `409 flow_limit`) | 50                                                |
| Steps, the ones inside conditions counted                | 20                                                |
| Conditions inside conditions                             | 3                                                 |
| Exit events                                              | 5                                                 |
| Entries in one `all`, or on the trigger                  | 10                                                |
| All waits on any one path                                | 30 days, a day less than events are kept at least |

## Routes

All under `/api/products/:id`, with the session cookie.

| Route                      | What it does                                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /flows`               | Oldest first, without the drafts                                                                                       |
| `POST /flows`              | `{ name, draft? }`. Without a draft, an empty one                                                                      |
| `GET /flows/:flowId`       | With the draft                                                                                                         |
| `PATCH /flows/:flowId`     | `{ name?, draft?, revision? }`. The draft replaces the stored one whole. `409 changed` as for a rule (docs/CHANGES.md) |
| `GET /flows/:flowId/check` | The full check. Stores nothing                                                                                         |
| `POST /flows/:flowId/test` | `{ event_id }`: Test                                                                                                   |
| `DELETE /flows/:flowId`    | Sets `deleted_at`; `?revision=` as for a rule                                                                          |

## Test

Test takes one stored event of the trigger's name and walks the draft as if every wait were over. It sends nothing and makes no run and no delivery; it writes only `flows.tested_at`, which an edit of the draft clears.

- `path` lists the steps the person passes, in order. A condition says which side it `took` and, per entry, whether it `holds` and why not. A message has its filled-in `fields` and its `stops`: no address, unsubscribed, a missing value. A message that would be skipped does not end the flow.
- `stops` beside it says what would keep the event from starting the flow (too old, a trigger condition) or has ended it since (an exit event). The path is shown all the same.
- A draft with problems answers `409 flow_has_problems` with the `problems` of the check. The provider's template is not looked at here.

## Tables

No foreign keys, so an older Worker can still remove a product (docs/RETENTION.md).

| Table            | Holds                                                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flows`          | Name, status, the draft and its revision, the live version, the rule it was converted from, `tested_at`                                                                               |
| `flow_versions`  | A copy per publish, never changed                                                                                                                                                     |
| `flow_runs`      | One person in one flow. The unique index `flow_runs_one_active` on `(flow_id, user_id)`, for active `once_at_a_time` runs, lets only one of two events at the same moment start a run |
| `flow_run_steps` | The steps a run passed: when, and with what result                                                                                                                                    |

`deliveries.flow_run_id` and `deliveries.flow_step_id` will mark a flow's message; its `rule_id` will hold the flow's id. Only `flows` is written today.
