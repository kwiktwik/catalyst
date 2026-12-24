# Flows

A flow takes one person through several steps after an event: wait, message, condition, end. A rule (docs/RULES.md) sends a single message and stays a rule: the two are listed together, and live side by side on the same event.

The var `PREVIEW_FEATURES` in `wrangler.jsonc` has `flows` in it. Taking it out is [the off switch](#the-off-switch): every route here answers `404`, no screen links to a flow, and nothing runs. Rules work the same either way.

## Where the code is

| Part                                                             | File                                                                                                                          |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| What a flow is; `readDraft`, what a save refuses                 | `src/worker/flows/definition.ts`                                                                                              |
| `checkFlow`, the full check                                      | `src/worker/flows/check.ts`                                                                                                   |
| `tryFlow`, the walk of Test                                      | `src/worker/flows/try.ts`                                                                                                     |
| List, read, create, edit, check, test, publish, turn off, delete | `src/worker/services/flows.ts`                                                                                                |
| `walk`, a person's way from one wait to the next                 | `src/worker/flows/walk.ts`                                                                                                    |
| `decideFlows`, what an event starts and ends                     | `src/worker/pipeline/flow-events.ts`                                                                                          |
| `advanceRun`, `tickRuns`, runs going on                          | `src/worker/pipeline/flow-runs.ts`                                                                                            |
| A flow's message before it is sent: `flowMessage`                | `src/worker/pipeline/dispatch.ts`                                                                                             |
| "Send to me"                                                     | `src/worker/services/flow-send.ts`                                                                                            |
| Routes                                                           | `src/worker/api/flows.ts`                                                                                                     |
| The builder                                                      | `src/client/flows/`; its pages are `Flow.tsx` and `Flows.tsx` in `src/client/pages/`                                          |
| The switch                                                       | `src/worker/preview.ts`                                                                                                       |
| The list of flows and rules, and its numbers                     | `src/client/pages/Rules.tsx`, `src/worker/services/counts.ts`                                                                 |
| Limits                                                           | `src/worker/limits.ts`                                                                                                        |
| `flows`, `flow_versions`, `flow_runs`, `flow_run_steps`          | `src/worker/db/schema.ts`, `migrations/0015_flows.sql`, `migrations/0016_flow_engine.sql`                                     |
| Tests                                                            | `test/flow-*.test.ts`; `flows.spec.ts`, `flow-why.spec.ts` and `flows-off.spec.ts` in `test/e2e/`; helpers in `test/flows.ts` |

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
- `repeated_step_id`: two steps with one id, wherever they are. A message's id comes from its step's id.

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

`step_id` is `null` for the trigger and the exit events. No problems means a whole flow. A message is also held against the provider's template, for a kind that lists them; when the provider cannot be asked, that is a warning. `?templates=skip` asks no provider: the builder checks after every save, and holds the lists itself.

Two messages with no wait between them, on any way through the flow, are a warning on the second one, because their order is not guaranteed.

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

| Route                          | What it does                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /flows`                   | Oldest first, without the drafts. `trigger_event`, `conditions`, `messages` and `channel_ids` are those of the live version, of the draft before the first publish |
| `POST /flows`                  | `{ name, draft? }`. Without a draft, an empty one                                                                                                                  |
| `GET /flows/:flowId`           | With the draft                                                                                                                                                     |
| `PATCH /flows/:flowId`         | `{ name?, draft?, revision? }`. The draft replaces the stored one whole. `409 changed` as for a rule (docs/CHANGES.md)                                             |
| `GET /flows/:flowId/check`     | The full check, `?templates=skip` without the providers. Stores nothing                                                                                            |
| `POST /flows/:flowId/test`     | `{ event_id }`: Test                                                                                                                                               |
| `POST /flows/:flowId/send`     | `{ event_id, trait, to, revision? }`: "Send to me"                                                                                                                 |
| `POST /flows/:flowId/publish`  | `{ revision? }`: the draft goes live and the flow is on. Answers `{ flow, warnings }`                                                                              |
| `POST /flows/:flowId/turn-off` | `{ people: "stop" \| "finish" }`, `stop` when left out                                                                                                             |
| `DELETE /flows/:flowId`        | Sets `deleted_at` and stops everyone inside; `?revision=` as for a rule                                                                                            |

## Test

Test takes one stored event of the trigger's name and walks the draft as if every wait were over. It sends nothing and makes no run and no delivery; it writes only `flows.tested_at`, which an edit of the draft clears.

- `path` lists the steps the person passes, in order. A condition says which side it `took` and, per entry, whether it `holds` and why not. A message has its filled-in `fields` and its `stops`: no address, unsubscribed, a missing value. A message that would be skipped does not end the flow.
- `stops` beside it says what would keep the event from starting the flow (too old, a trigger condition) or has ended it since (an exit event). The path is shown all the same.
- A draft with problems answers `409 flow_has_problems` with the `problems` of the check. The provider's template is not looked at here.

**Send to me** (`POST …/send`) sends the messages on that path to one typed address, at once and without the waits, filled in with the event's person.

- Only channels that send to `trait`, like `email`, take part. A kind with no address, like a webhook, never does.
- Everything that can be refused is refused before the first message: a draft with problems, a wrong address, an address that unsubscribed.
- The answer is `{ messages: [{ step_id, sent, reason }] }`. These messages are not rows in `deliveries`, and their unsubscribe link is the test user's.

## Publishing and turning off

**Publish** runs the full check first: any problem is `409 flow_has_problems` with the `problems`, and a provider that cannot be asked is a warning. Then, in one batch, it stores the checked draft as the next `flow_versions` row, makes that the live version, stores it as the draft too, and sets the flow to `on`. Publishing what is live already changes nothing.

| Action             | People already inside                                                          |
| ------------------ | ------------------------------------------------------------------------------ |
| Edit               | Nothing changes: an edit goes to the draft                                     |
| Publish again      | They finish on the version they entered, with its messages and its exit events |
| Turn off, `stop`   | Everyone stops now, and what they still had waiting is skipped as `flow_off`   |
| Turn off, `finish` | They go on to the end. The flow is `finishing` and takes nobody new            |
| Delete             | Everyone stops                                                                 |

A flow is `finishing` until its runs **and their messages** are over; a message can be retried for about 8.6 hours. The cron then sets it to `off`. Publish and turn off raise `revision`, as on and off do for a rule. Turning off takes no revision, because stopping must always work.

`live_version` in an answer is the number of the last published version, `unpublished_changes` says whether the draft differs from it, and `people_inside` counts the active runs on every version.

## The list

`/products/:productId/flows` lists flows and rules together, oldest first. Each says its name, its state, what starts it, how many people are inside, how many messages went out in 7 days (a link to them on Messages) and who changed it last. What a flow says is what people go through now, not an edit that is not published. **New flow** makes a flow. A rule is marked "Rule", keeps its `⋯` menu and opens in its own editor; `/flows/new` links to a new one for a single message.

The two numbers come from `GET /api/products/:id/rules/counts`, `{ counts: { "<rule or flow id>": { people_inside, sent_7_days } } }`, asked again every minute. One with nothing to count is left out. The people inside a rule are those whose message still has to go out. A message that was sent and that the provider then could not deliver is not a sent one.

## On the other screens

| Screen   | What it says of a flow                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Messages | A flow's message is listed with the flow's name, and the filter **Rule or flow** takes both. The open message says when the person entered, and its fix opens the step it comes from |
| Events   | One line per flow that listens, with a link to each message it made for this event                                                                                                   |
| A person | One timeline: entered, each wait that ended, each condition with yes or no, the messages, and how the person left (docs/EVENTS.md)                                                   |
| Home     | Steps 3 to 5 and "Needs attention" (docs/HOME.md)                                                                                                                                    |

## The builder

`/flows/new` offers three starting points and a block for a coding agent, and `/flows/:flowId` is the builder: the steps from top to bottom, and the settings of the chosen one beside them. Under 1024 pixels the settings open over the steps. `?step=<step id>` opens that step, and `?step=:test` opens Test: links from a message and from Home use it.

- **The draft saves itself** (`autosave.ts`): 600 ms after the last change, and at the latest 1200 ms after the first. The header says "Saving…", "Saved" or "Not saved", with the reason below it. Saves, publish and turn off go one after the other, so a person never conflicts with their own save. After `409 changed` nothing is saved until the person chooses "Load theirs" or "Keep mine". Leaving the page saves first, and asks only when that fails.
- **State**: Draft, On, "On, with unpublished changes", Finishing, Off. "Has a problem" stands beside it, and each problem of the check on its step. Turn on and Publish changes run the check first and open the first problem.
- **Steps**: **+** between any two steps adds one. Move up and Move down in a step's `⋯` go through every gap in reading order, also into and out of the sides of a condition, so the keyboard reaches everything a drag does (`tree.ts`).
- **Test** saves, then marks the path on the steps until the flow changes. "Send to me" is under it and asks first, with the address in the question.
- **Turn on, Publish changes, Turn off and Delete** read how many people are inside just before they ask (`live.tsx`).

The builder names no channel kind: the message editor, the template picker and the preview are those of a rule.

## Running

1. **An event: rules first, then flows.** `processEvent` stores and publishes the rules' messages before it looks at flows. An error in the flow part is caught and logged (`event_flows_failed`), and that part goes back on `catalyst-events` by itself as `{ "type": "flow_event", "product_id", "event_id" }`. So it never stops, delays or repeats a rule.
2. **An event is decided once.** `decideFlows` ends the runs the event is an exit event of, then starts the live flows it is the trigger of, and sets `events.flows_decided_at`, all in one batch. Every statement in it applies only while that column is empty. A crash before the batch loses nothing, and a replay never starts a flow its first copy did not start. An event stored while flows were off, by an older Worker, or as a sample is closed from the beginning.
3. **A run** is one person in one flow. Its id comes from SHA-256 of `flow_id:event_id`. Starting it puts `{ "type": "run", "id" }` on `catalyst-events`. Of two events at the same moment the index `flow_runs_one_active` lets one start; the other is recorded as `already_in_flow` (docs/EVENTS.md).
4. **`advanceRun`** reads the version the person entered, goes through the steps in memory up to the next wait, and stores the steps passed, the messages and the new place in one batch. Each statement applies only while the run still stands where it was read, so a message that comes twice moves the run once.
5. **The cron** publishes the runs whose `due_at` has passed, up to 1000 a tick, and those whose lease (10 minutes) ran out because their message was lost.

The first wait counts from when the event was received, as a rule's does. Waits in a row add up exactly. After a message, the next wait counts from that message.

Two messages with no wait between them may arrive in either order; the check warns about it.

### Messages

A flow's message is a row in `deliveries`, so claims, retries, receipts and the unsubscribe check are those of a rule (docs/RULES.md). Its id comes from `run_id:step_id`: one step sends a person at most one message. `rule_id` holds the flow's id, and `flow_run_id` and `flow_step_id` mark it. A webhook receives the flow's id and name in `rule`.

Before every send, retries included, `dispatch` looks at the run, not at the flow's status:

| The run                          | Its message                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------ |
| Active, or came to its end       | Goes out, unless an exit event has happened since (`exit_event_happened`)      |
| Ended by an exit event or a stop | Skipped with that reason: `exit_event_happened`, `flow_off` or `held_too_long` |

Then come the checks of a rule's message: channel, address, unsubscribed, missing value. A skipped message does not end the flow.

Exit events are looked for when they arrive, when a run goes on, and before a send, so the order in which events arrive does not matter.

### The off switch

Take `flows` out of `PREVIEW_FEATURES` in `wrangler.jsonc` and merge it, which deploys it (docs/DEPLOY.md): the consumer and the cron run no flow query, and flow messages are **held**. They are not sent, not skipped, and not counted in `/health`. Rules go on. Events that arrive meanwhile start no flow, also not later.

On the screens the menu has **Rules** again and `/flows` leads there. What already happened stays readable: messages, events and timelines keep the flow's name, without a link to it. Home counts rules only.

Switched on again, everything held goes on from where it stood. A step or message more than 24 hours late (`limits.flowLateMs`) ends as `held_too_long`, so nobody gets a stale one.

Prefer the switch to a rollback: a Worker from before flows skips each flow message that falls due as `rule_off`, and it is lost.

### D1 calls

A batch counts as one. An `event` message makes at most 11 calls: 9 as a rule, 2 more when another copy of the same event wrote in between. A `run` message makes 4. So a full batch of 50 stays under 600, and D1 allows 1000 on the Free plan. `test/flow-once.test.ts` counts them.

## Tables

No foreign keys, so an older Worker can still remove a product (docs/RETENTION.md).

| Table            | Holds                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flows`          | Name, status (`draft`, `on`, `finishing`, `off`), the draft and its revision, the live version, the rule it was converted from, `tested_at`                 |
| `flow_versions`  | A copy per publish, never changed                                                                                                                           |
| `flow_runs`      | One person in one flow: the version, the wait they are in, `due_at`, the lease, and `active`, `finished` (came to the end) or `ended` with an `exit_reason` |
| `flow_run_steps` | The steps a run passed: when, and `done`, or `yes` or `no` for a condition. How a message ended is in `deliveries`                                          |

## When something is wrong

- **An event started no flow.** Its `outcomes` say why (docs/EVENTS.md). Nothing recorded for the flow: it was not on, or flows were switched off, when the event arrived.
- **People do not go on.** `/health` `oldest_overdue_run_seconds` should stay under a minute or two. Worker logs: `queue_flow_failed` for a run or event that failed, `cron_flows_failed` for the cron. A message that failed 5 times is in `catalyst-dlq`; the cron sends a run's message again.
- **A flow stays `finishing`.** Someone is still inside (`people_inside`), or a message is still being retried.
