# Flows

A flow takes one person through several steps after an event: wait, message, condition, end. A rule (docs/RULES.md) sends a single message and stays a rule until a person [converts it](#a-rule-becomes-a-flow): the two are listed together, and live side by side on the same event.

The var `PREVIEW_FEATURES` in `wrangler.jsonc` has `flows` in it. Taking it out is [the off switch](#the-off-switch): every route here answers `404`, no screen links to a flow, and nothing runs. Rules work the same either way.

## Where the code is

| Part                                                                     | File                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What a flow is; `readShape` and `readDraft`, what a save refuses         | `src/worker/flows/definition.ts`                                                                                                                                                                                                                                                 |
| `checkFlow`, the full check                                              | `src/worker/flows/check.ts`                                                                                                                                                                                                                                                      |
| `tryFlow`, the walk of Test                                              | `src/worker/flows/try.ts`                                                                                                                                                                                                                                                        |
| List, read, create, edit, check, test, publish, turn off, delete         | `src/worker/services/flows.ts`                                                                                                                                                                                                                                                   |
| Who is at which step, a person's flows, "Remove from flow"               | `src/worker/services/flow-people.ts`, `src/client/flows/people.tsx`                                                                                                                                                                                                              |
| A rule becomes a flow: the draft, and the switch                         | `src/worker/services/convert.ts`, `src/worker/pipeline/converted.ts`                                                                                                                                                                                                             |
| The key of a flow: its check, its SQL, its warning                       | `src/worker/flows/key.ts`, `src/worker/services/flow-key.ts`                                                                                                                                                                                                                     |
| `reachOn`, whether a person can be reached on a medium                   | `src/worker/reach.ts`                                                                                                                                                                                                                                                            |
| `walk`, a person's way from one wait to the next                         | `src/worker/flows/walk.ts`                                                                                                                                                                                                                                                       |
| `decideFlows`, what an event starts and ends                             | `src/worker/pipeline/flow-events.ts`                                                                                                                                                                                                                                             |
| Who is held out                                                          | `src/worker/flows/holdout.ts`; the goal's counts are in `src/worker/services/flow-people.ts`                                                                                                                                                                                     |
| Allowed hours: the check, the words, `opensAt`; for one person           | `src/worker/send-hours.ts`, `src/worker/person-hours.ts`, `src/client/send-hours.tsx`                                                                                                                                                                                            |
| `advanceRun`, `tickRuns`, runs going on                                  | `src/worker/pipeline/flow-runs.ts`                                                                                                                                                                                                                                               |
| A flow's message before it is sent: `flowMessage`                        | `src/worker/pipeline/dispatch.ts`                                                                                                                                                                                                                                                |
| "Send to me"                                                             | `src/worker/services/flow-send.ts`                                                                                                                                                                                                                                               |
| An agent's tools, and what a publish approval shows                      | docs/MCP.md                                                                                                                                                                                                                                                                      |
| Routes                                                                   | `src/worker/api/flows.ts`, `src/worker/api/flow-people.ts`                                                                                                                                                                                                                       |
| The builder                                                              | `src/client/flows/`; its pages are `Flow.tsx` and `Flows.tsx` in `src/client/pages/`                                                                                                                                                                                             |
| The switch                                                               | `src/worker/preview.ts`                                                                                                                                                                                                                                                          |
| The list of flows and rules, and its numbers                             | `src/client/pages/Rules.tsx`, `src/worker/services/counts.ts`                                                                                                                                                                                                                    |
| Limits                                                                   | `src/worker/limits.ts`                                                                                                                                                                                                                                                           |
| `flows`, `flow_versions`, `flow_runs`, `flow_run_steps`, `flow_holdouts` | `src/worker/db/schema.ts`, `migrations/0015_flows.sql`, `migrations/0016_flow_engine.sql`, `migrations/0017_converted_rules.sql`, `migrations/0018_flow_request_id.sql`, `migrations/0030_message_conditions.sql`, `migrations/0031_run_key.sql`, `migrations/0035_holdouts.sql` |
| Tests                                                                    | `test/flow-*.test.ts`; `flows.spec.ts`, `flow-people.spec.ts`, `flow-why.spec.ts`, `flow-choices.spec.ts`, `pause.spec.ts` and `flows-off.spec.ts` in `test/e2e/`; helpers in `test/flows.ts` and `test/converted.ts`                                                            |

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
- Everything in `all` must hold. An entry is `{ path, op, value }` on the trigger event's properties or the person's traits now, exactly as in a rule (docs/RULES.md), or `{ event, op }` with `happened` or `not_happened`: whether the person did that event since entering. It may also be [about a message or a medium](#asking-about-a-message-and-about-reaching-someone).
- "Since entering" and exit events compare `occurred_at` with the `occurred_at` of the trigger event, as a rule's "unless" does. An older event that arrives late does not count.
- `entry` is `once_at_a_time` (the default) or `every_time`, how rules behave.
- `no_reentry_seconds` keeps someone who entered from entering again for so long ([below](#not-again-for-a-while)). Left out, they can enter again at once.
- `holdout_percent` (1 to 50) keeps so many of a hundred people out, and `goal` names an event to count by ([below](#holdout-and-goal)). Left out, nobody is held out and nothing is counted.
- `key`, like `properties.order_id`, gives a person [one run per order](#one-run-per-order). Left out, one run per person.
- `message` holds the message fields of the channel's kind (docs/CHANNELS.md). A message step may also have `retry_hours`, like `[3, 6, 12]`: when to try again after the provider said "not now for this person" (docs/RULES.md, "Not now"). Left out, it is not tried again.
- A message step may have `send_hours`: the hours of the day it may go out ([below](#allowed-hours)). Left out, any hour.
- A message step may have `transactional: true`: an unsubscribe from marketing does not stop it, and the message cap leaves it out (docs/UNSUBSCRIBE.md, "Kind of message"). Left out, it is marketing.
- `not_counted: true` on the flow leaves its messages out of the product's message cap: they do not count for it, and it does not stop them (docs/RULES.md, "Message cap"). Left out, they count like all others.

## One run per order

`"key": "properties.order_id"` on the flow, for someone who can have two orders, bookings or carts at once. One key per flow, off by default. `flow_key` in `PREVIEW_FEATURES` turns it on (docs/DEPLOY.md): without it a save that gives a flow a key is `400 invalid_key`, one that is there already stays, and live flows go on with theirs.

- **A person is inside once per value.** With `once_at_a_time` a second event of the same order starts nothing (`already_in_flow`), one of another order starts a run of its own.
- **Exit events and "has happened since" count only with the same value** as in the event that started the run. This holds everywhere they are looked for: when the event arrives, when the run goes on, before a send, and in Test.
- **An event without the property** starts nothing (`condition_failed`, with the key as `path`), ends nothing and answers no condition. The check looks at the latest 100 events of each name from the last 7 days, samples left out, and warns when some lack it. Such a warning has `step_id: null` and a `field`.
- **The value** is text, a number, `true` or `false`, of 1 to 200 characters. It is compared as text, so `17` and `"17"` are the same; capitals and spaces count. Anything else is no value.
- **`no_reentry_seconds` counts per value.** Someone who came in for one order can come in for another at once, and not again for the first until the time is over. The start panel says so.
- **A version decides for its own people.** A run ends by the key of the version it is on. Who may come in is decided by the live version's key, compared with the events that started the runs still there, whatever version those are on. So after a key is published, or another one, nobody comes in twice for the same value, and a new value starts a run of its own, also beside a run that came in without a key. After the key is taken out, nobody who is still inside comes in again.
- "Remove from flow", a stop and deleting a user take all runs of the person. `people_inside` counts runs, so someone with two orders counts twice. A step's list, a person's flows and their timeline say the value, or dots for a sensitive one (docs/EVENTS.md).

`flow_runs.run_key` holds `properties.order_id=17`, or `''` without a key, and is part of the index `flow_runs_one_active`. The SQL that reads a value is in `src/worker/flows/key.ts`, in one place.

## Asking about a message, and about reaching someone

Two more kinds of entry in a condition step's `all`. They count towards its 10 like the others. `message_conditions` in `PREVIEW_FEATURES` turns them on (docs/DEPLOY.md): without it a save that adds one is `400 invalid_condition`, one that is there already stays, and live flows go on with theirs.

| Entry                                                             | Holds when                                                                                                       |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `{ "message": "s2", "op": "sent" }`                               | The message of step `s2` went out, or may have. `delivered` and `read` ask for more; `read` is also `delivered`  |
| `{ "message": "s2", "op": "not_sent" }`                           | It was skipped, it failed, or it still waits or is retried. `not_delivered` and `not_read` are the opposites too |
| `{ "medium": "email", "op": "reachable" }`                        | The person has an address on that medium, and nothing stops a marketing message to it                            |
| `{ "medium": "email", "op": "reachable", "transactional": true }` | The same for a transactional message (docs/UNSUBSCRIBE.md, "Kind of message")                                    |

So a second channel can take over from the first: message, wait, condition with `not_sent`, and the other message in `yes`.

**Nobody gets both.** When the person takes the side for "it has not gone out" and the message still waits or is retried, it is stopped: `skipped`, `replaced`. That is the "Yes" of a `not_…` and the "No" of the others. The stop, the next messages and the person's new place are stored in one batch, which applies only while the message has not gone out. If it went out in between, the run looks again and takes the other side.

**What is not known counts as sent.** A message that is being sent at that moment, and one with a try that ended without an answer (a timeout, a lost connection, a crash in the middle: `deliveries.may_be_sent`), may have reached the person. So `not_sent` does not hold for it, also when a later try was refused. The person may then get neither message, and never gets two.

- The message must come before the condition on every way there. Another one is a problem of the check.
- `delivered` and `read` about a channel whose kind reports neither (it has no `callback`, docs/CHANNELS.md) are a problem. So is `read` about a kind that reports only deliveries, like email, and `delivered` about an email channel that never had a report.
- A message that bounced for good counts as not sent, so another channel can take over.
- Any other channel whose delivery updates are not set up yet (docs/CHANNELS.md) reports nothing either, so `delivered` and `read` never hold for it. The check does not see that.
- `not_delivered` and `not_read` also hold for a message that went out and was not reported yet. Whoever is sent another message then can get both. Only `not_sent` rules that out.
- No wait between the message and the condition is a warning: Catalyst may not know yet. Nothing has gone out by then, so on the side for `not_sent` the message is always stopped.
- The answer is given once. A report that comes later does not take the person to the other side.
- `reachable` knows the address, whether it bounced, and the unsubscribes at that moment. It does not look at the message cap, a missing value or whether a channel for that medium is connected.
- While `transactional` is switched off every unsubscribe stops every message, and `reachable` with `transactional` says the same.
- Test takes each message that would go out as sent, delivered and not read, and one that would be skipped as not sent. Its `note` on the condition says so.
- `flow_run_steps.found` keeps what the condition found, and the person's timeline says it.

## Not again for a while

With `no_reentry_seconds` (60 to 2592000, 1 minute to 30 days) a person who entered cannot enter that flow again for that time, whatever `entry` says.

- It counts from when they last came in, on any version, however that ended: finished, an exit event, removed by someone, or still inside. An event received exactly that long after it starts the flow again.
- In a flow with a key it counts [for each value](#one-run-per-order) by itself.
- An event inside that time starts nothing and is recorded as `entered_recently` (docs/EVENTS.md), also for someone who is still inside. It does not make the time longer.
- The live version's value counts, for people who came in before it was published too.
- Test says it under `stops`, as if the event came in now. The run this very event started is not held against it.

## Holdout and goal

`"holdout_percent": 10` on the flow keeps 10 of a hundred people who would enter out of it, to see what the flow itself brings. Off by default, a whole number from 1 to 50 (`limits.holdoutPercent`); `0` is off.

- **One side per person and flow.** The place comes from SHA-256 of the flow's id and the `user_id` (`src/worker/flows/holdout.ts`), nothing is stored for it. So the same person is always on the same side of a flow, a higher percent keeps everyone who was held out, and the side in one flow says nothing about another. A copy of a flow has an id, and sides, of its own.
- **After a merge** (docs/MERGE.md) the id that stays decides the side. Someone who was on both sides before counts in both lines of the goal.
- **Who is held out enters nothing.** The event has the outcome `held_out` (docs/EVENTS.md); the event, the person's timeline, `explain` and Test say "Held out". A row in `flow_holdouts` is written, and one message event `message.skipped` with the reason `holdout` (docs/MESSAGE_EVENTS.md).
- **It counts as an entry would.** One row and one message event for each event that would have let them in, so none with `no_reentry_seconds` while that time since the last one is not over; the event still says `held_out`.
- **People inside stay.** A new percent decides for new entries. Someone who is inside goes on, and an event meanwhile says `already_in_flow`.
- **Not with a transactional message.** People need that one, so the check refuses the two together.

`"goal": { "event": "order_paid", "days": 7 }` names what the flow is there for, with 1 to 30 days (`limits.goalDays`). It changes nothing in who gets what. **People** then shows two lines, of those who entered and of those held out: how many did it.

- A person did it when the event's `occurred_at` is after that of the event that let them in, or would have, and at most so many days later, the last moment included.
- Each person counts once, from their first time in the days looked at. In a flow with a `key` it is once per value, and the goal has to carry the same value; the check warns about events that lack it.
- It looks at the last 30 days (`limits.flowPeopleDays`), and no further back than the publish that set the percent as it is now. So both lines are about the same days. A change of the percent starts them again.
- They are counts, not statistics: a small group says little, and the latest people still have time.
- `GET /flows/:flowId/goal` has the numbers. It reads every person of those days, so the screen asks once and not every few seconds.

## Saving and checking are two things

**A save allows gaps.** A missing event, wait, channel, message or condition is stored as it is, and so is a flow over its limits. Refused, with nothing stored:

- `invalid_draft`: a value of the wrong type, a step without an id (1 to 50 letters, digits, `_`, `-`) or of an unknown type, steps nested more than 20 deep, or more than 256 KB. The answer has `step_id` when it is about one step.
- `repeated_step_id`: two steps with one id, wherever they are. A message's id comes from its step's id.

The routes answer with the first of these. `readShape` finds all of them, which is what an agent gets (docs/MCP.md).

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

`step_id` is `null` for the trigger, the exit events and the key. No problems means a whole flow. A message is also held against the provider's template, for a kind that lists them; when the provider cannot be asked, that is a warning. `?templates=skip` asks no provider: the builder checks after every save, and holds the lists itself.

Two messages with no wait between them, on any way through the flow, are a warning on the second one, because their order is not guaranteed.

| Limit                                                    | Value                                             |
| -------------------------------------------------------- | ------------------------------------------------- |
| Flows in a product (refused on create: `409 flow_limit`) | 50                                                |
| Steps, the ones inside conditions counted                | 20                                                |
| Conditions inside conditions                             | 3                                                 |
| Exit events                                              | 5                                                 |
| `no_reentry_seconds`                                     | 60 to 2592000 (30 days), a whole number           |
| `holdout_percent`                                        | 1 to 50, a whole number                           |
| Days of a `goal`                                         | 1 to 30, a whole number                           |
| Entries in one `all`, or on the trigger                  | 10                                                |
| All waits on any one path                                | 30 days, a day less than events are kept at least |

## Routes

All under `/api/products/:id`, with the session cookie.

| Route                                   | What it does                                                                                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /flows`                            | Oldest first, without the drafts. `trigger_event`, `conditions`, `messages` and `channel_ids` are those of the live version, of the draft before the first publish               |
| `POST /flows`                           | `{ name, draft? }`. Without a draft, an empty one                                                                                                                                |
| `GET /flows/:flowId`                    | With the draft, and `last_change`: who changed the flow last, and when                                                                                                           |
| `PATCH /flows/:flowId`                  | `{ name?, draft?, revision? }`. The draft replaces the stored one whole. `409 changed` as for a rule (docs/CHANGES.md)                                                           |
| `GET /flows/:flowId/check`              | The full check, `?templates=skip` without the providers. Stores nothing                                                                                                          |
| `POST /flows/:flowId/test`              | `{ event_id }`: Test                                                                                                                                                             |
| `POST /flows/:flowId/send`              | `{ event_id, trait, to, revision? }`: "Send to me"                                                                                                                               |
| `POST /flows/:flowId/publish`           | `{ revision?, people? }`: the draft goes live and the flow is on. `people: "stop"` also stops everyone on an older version; `finish` when left out. Answers `{ flow, warnings }` |
| `POST /flows/:flowId/turn-off`          | `{ people: "stop" \| "finish" }`, `stop` when left out                                                                                                                           |
| `POST /flows/:flowId/pause`, `…/resume` | Holds its messages, or lets them go on (docs/RULES.md, \"Pause\"). `409 flow_off` when it is not on or finishing                                                                 |
| `POST /flows/:flowId/copy`              | `{ product_id }`: the draft, as a new flow in another product of the same account, with every channel to choose again. Answers `{ flow, product }`                               |
| `GET /flows/:flowId/people`             | Per step of the live version, who waits there and who passed it ([below](#people-in-a-flow))                                                                                     |
| `GET /flows/:flowId/goal`               | How many did the goal, of who entered and who was held out ([below](#holdout-and-goal)); `null` without one                                                                      |
| `GET /flows/:flowId/people/:stepId`     | The people at that step, 50 a page; `?after=` with the `next_after` of the page before                                                                                           |
| `GET /users/:userId/flows`              | The flows a person is in now, each with the steps they are at                                                                                                                    |
| `DELETE /users/:userId/flows/:flowId`   | "Remove from flow". Answers `{ removed }`, `false` when they were not in it                                                                                                      |
| `POST /rules/:ruleId/convert`           | The draft of a flow that does what the rule does ([below](#a-rule-becomes-a-flow)): `201`, or `200` with the one there is                                                        |
| `DELETE /flows/:flowId`                 | Sets `deleted_at` and stops everyone inside; `?revision=` as for a rule                                                                                                          |

## Test

Test takes one stored event of the trigger's name and walks the draft as if every wait were over. It sends nothing and makes no run and no delivery; it writes only `flows.tested_at`, which an edit of the draft clears.

- `path` lists the steps the person passes, in order. A condition says which side it `took` and, per entry, whether it `holds` and why not; its `note` says what Test took the messages for that it asks about. A message has its filled-in `fields` and its `stops`: no address, unsubscribed, a missing value, the message cap. `held_until` is when its allowed hours open, or `null` when it could go out now, and `cap` is `{ messages, days, sent }`, where the person stands under the cap, or `null`. A message that would be skipped does not end the flow. `transactional` is its kind, and `note` says that it would still send although the person unsubscribed from marketing, or is `null`.
- `stops` beside it says what would keep the event from starting the flow (too old, a trigger condition, `no_reentry_seconds`, the holdout) or has ended it since (an exit event). The path is shown all the same.
- A draft with problems answers `409 flow_has_problems` with the `problems` of the check. The provider's template is not looked at here.

**Send to me** (`POST …/send`) sends the messages on that path to one typed address, at once and without the waits, filled in with the event's person.

- Only channels that send to `trait`, like `email`, take part. A kind with no address, like a webhook, never does.
- It ignores allowed hours and the message cap, and counts for nothing.
- Sensitive values (docs/EVENTS.md) are dots in it, as in Test.
- Everything that can be refused is refused before the first message: a draft with problems, a wrong address, an address that unsubscribed or bounced.
- The answer is `{ messages: [{ step_id, sent, reason }] }`. These messages are not rows in `deliveries`, and their unsubscribe link is the test user's.

## Publishing and turning off

**Publish** runs the full check first: any problem is `409 flow_has_problems` with the `problems`, and a provider that cannot be asked is a warning. Then, in one batch, it stores the checked draft as the next `flow_versions` row, makes that the live version, stores it as the draft too, and sets the flow to `on`. Publishing what is live already changes nothing.

| Action                | People already inside                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| Edit                  | Nothing changes: an edit goes to the draft                                                              |
| Publish again         | They finish on the version they entered, with its messages and its exit events                          |
| Publish again, `stop` | Everyone on an older version stops now, and what they still had waiting is skipped as `version_stopped` |
| Turn off, `stop`      | Everyone stops now, and what they still had waiting is skipped as `flow_off`                            |
| Turn off, `finish`    | They go on to the end. The flow is `finishing` and takes nobody new                                     |
| Pause                 | They go on, and new people enter. Its messages are held until Resume (docs/RULES.md, \"Pause\")         |
| Delete                | Everyone stops                                                                                          |

A flow is `finishing` until its runs **and their messages** are over; a message can be retried for about 8.6 hours, and with `retry_hours` for up to 72 and those 8.6. Allowed hours add the time until they open. A stop or a delete waits neither for the slow tries nor for a message held for its hours: they are skipped at once (`flow_off`, `version_stopped`), and one that was about to go out is no longer held for its hours but skipped the same way (`deliveries.stopped_as`), and a flow that is off starts no new one. The cron then sets it to `off`. Publish and turn off raise `revision`, as on and off do for a rule. Turning off takes no revision, because stopping must always work.

`live_version` in an answer is the number of the last published version, `unpublished_changes` says whether the draft differs from it, and `people_inside` counts the active runs on every version.

## The builder: List and Visual

The switch above the steps shows one flow in two ways: **List**, the steps under each other, and **Visual**, the same steps drawn as a canvas. It changes nothing in the flow. Both show one draft and use one set of edit functions, so saving, the checks, Test, publishing and the MCP tools know nothing about it. The choice is kept in the browser (`localStorage`, `catalyst.flow-look`); List is the default.

| Part                                                       | File                                       |
| ---------------------------------------------------------- | ------------------------------------------ |
| The switch, and the loading of the canvas                  | `src/client/flows/visual.tsx`              |
| Steps to parts, their places and the lines: `drawFlow`     | `src/client/flows/graph.ts`                |
| The drawing with React Flow, zoom, and what is in the view | `src/client/flows/canvas.tsx`              |
| The cards, the `+` and the `⋯` of both views               | `src/client/flows/steps.tsx`, `people.tsx` |
| Every edit of the steps                                    | `src/client/flows/tree.ts`                 |

- **The places are worked out, not stored.** A list of steps is a straight column; under a condition stand the columns of Yes and No, each as wide as what is in it, and they join where the flow goes on. So parts cannot overlap, and nobody drags a card to a place or draws a line: the definition has no loops or jumps that a line could stand for.
- A side that reaches an `end` has no line out. Steps behind an `end` are drawn on a dashed line, because nobody gets there.
- A `+` is on every line that someone can take. A step is moved by dragging it to a `+`, or with **Move up** and **Move down** in its `⋯`, as in the list.
- After Test, the lines the event took are green, and the marks on the steps are those of the list. **People** has the same switch, with the counts on the steps and no `+`.
- The canvas opens at the top, no smaller than 70%. **Fit to screen** shows all of it. The open step, and whatever gets the keyboard's focus, is moved into the view.
- React Flow (`@xyflow/react`, MIT) is loaded when the canvas is first opened, and by no other page. Import it only in `canvas.tsx`, and load that file only through `visual.tsx`.

## People in a flow

**People**, beside **Steps** in the builder (`?view=people`), shows the live version, as a list or [drawn](#the-builder-list-and-visual), with two counts on each step: `waiting here 38 · passed 412`. Choosing a step lists the people there with when their wait ends, the first one on top.

- **Waiting** is the active runs at that step now, on every version that has it. Only a wait keeps people.
- **Passed** counts the runs that passed the step in the last 30 days (`limits.flowPeopleDays`), also on every version. In a flow with `entry: every_time` one person counts once per run.
- **Held out**, beside `came in` on the start, counts the entries a [holdout](#holdout-and-goal) kept out in the same days. A flow with a goal has its two lines above the steps.
- `earlier` holds the waits that only an older version has and where someone still is. They stand below the steps.

A person's page lists the flows they are in, with the step and when the wait ends. **Remove from flow** ends all their runs in that flow as `removed_from_flow`; what it still had waiting for them is skipped with the same reason. It is in the log (docs/CHANGES.md). The next event that starts the flow takes them in again, unless its `no_reentry_seconds` is not over.

## A rule becomes a flow

Nothing converts a rule by itself: a person chooses **Convert to flow** in its `⋯` or on its page.

1. **Convert** makes a draft with the rule's name, event, conditions, wait, "unless" event (as the exit event), channel and message, and `entry: every_time`, because a rule sends for every event. `flows.source_rule_id` is the rule. The rule goes on as it is, and an edit of it does not reach the draft. A rule has at most one such flow (the index `flows_source_rule`); asked again, convert answers with it. A rule whose stored conditions cannot be read is refused.
2. **Turning the flow on retires the rule**, in the same batch: `rules.retired_at` is set. The rule matches no event any more, is in no list, does not count towards the limit, and a change of it is `409 rule_converted`. `enabled` stays true, so **the messages it had waiting still go out**, at their time and with every check. `replaces` in the flow's answers says how many. A rule that was off when the flow was turned on has nothing left to send: what it had waiting is skipped as `rule_off`.
3. **From then on the rule follows its flow.** Turned off with `stop`, or deleted, the rule's `enabled` goes to false at once and its waiting messages are skipped as `flow_off`. With `finish` the flow stays `finishing` until those have gone out too, and then the rule is turned off. Publishing again with `stop` skips them as `version_stopped`. Turning the flow on again turns the rule's `enabled` on again.

A webhook that reads `rule.id` gets the flow's id once the flow sends.

### One event sends once

The rule and its flow share one key per event: the id the rule's message has for it, `dlv_` from `rule_id:event_id`.

- A run starts only when no delivery has that id. An event the rule used already never starts the flow, also not in a replay.
- A run that starts stores a delivery with that id in the same batch: `skipped`, `converted_to_flow`, the rule's `rule_id` and the run's `flow_run_id`. So whatever matches rules later, an older Worker included, finds the id taken. That row is no message: every read of messages leaves it out (`isMessage` in `converted.ts`), and a new one must too.

### After a rollback

A Worker from before this does not know `retired_at`: the rule is simply on again and sends for new events. So that the flow does not send as well, a flow made from a rule keeps its live version in `flows.converted_version_id` and leaves `live_version_id` empty; the older Worker finds no version to start. People inside go on, because their run names its version. Rolled forward, the flow takes over again. Read the live version with `liveVersionOf`, never from one column.

With flows switched off, a converted rule stays retired, like every flow stays still. Its waiting messages go out.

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

- **The draft saves itself** (`autosave.ts`): 600 ms after the last change, and at the latest 1200 ms after the first. The header says "Saving…", "Saved" or "Not saved", with the reason below it. Saves, publish and turn off go one after the other, so a person never conflicts with their own save. After `409 changed` nothing is saved until the person chooses "Load theirs" or "Keep mine".
- **Someone else's change** shows by itself: the flow is read again every few seconds, the newer draft is loaded, and "Changed by …" stands above the steps until the person closes it. While they have an edit of their own that is not saved, nothing is loaded; their save then meets the `409 changed` above. Leaving the page saves first, and asks only when that fails.
- **State**: Draft, On, "On, with unpublished changes", Finishing, Off. "Has a problem" stands beside it, and each problem of the check on its step. Turn on and Publish changes run the check first and open the first problem.
- **Steps**: **+** between any two steps adds one. Move up and Move down in a step's `⋯` go through every gap in reading order, also into and out of the sides of a condition, so the keyboard reaches everything a drag does (`tree.ts`).
- **Test** saves, then marks the path on the steps until the flow changes. "Send to me" is under it and asks first, with the address in the question.
- **Turn on, Publish changes, Turn off and Delete** read how many people are inside just before they ask (`live.tsx`). With someone on the version before, Turn on and Publish changes offer "Stop everyone on the old version" with the count; the messages a replaced rule still has waiting are in it.
- **Copy to another product** in the `⋯` makes a draft there and opens it (`copy.tsx`).

The builder names no channel kind: the message editor, the template picker and the preview are those of a rule.

## Running

1. **An event: rules first, then flows.** `processEvent` stores and publishes the rules' messages before it looks at flows. An error in the flow part is caught and logged (`event_flows_failed`), and that part goes back on `catalyst-events` by itself as `{ "type": "flow_event", "product_id", "event_id" }`. So it never stops, delays or repeats a rule.
2. **An event is decided once.** `decideFlows` ends the runs the event is an exit event of, then starts the live flows it is the trigger of, and sets `events.flows_decided_at`, all in one batch. Every statement in it applies only while that column is empty and each flow still has the live version that was read. If a publish came in between, nothing is written and the event is read again, so "Stop everyone on the old version" misses nobody. A crash before the batch loses nothing, and a replay never starts a flow its first copy did not start. An event stored while flows were off, by an older Worker, or as a sample is closed from the beginning.
3. **A run** is one person in one flow. Its id comes from SHA-256 of `flow_id:event_id`. Starting it puts `{ "type": "run", "id" }` on `catalyst-events`. Of two events at the same moment the index `flow_runs_one_active` lets one start; the other is recorded as `already_in_flow` (docs/EVENTS.md). `no_reentry_seconds` is asked in the statement that starts the run, so two events at the same moment start one run there too. For someone who is [held out](#holdout-and-goal) the same batch writes a row in `flow_holdouts` instead, by the same rules.
4. **`advanceRun`** reads the version the person entered, goes through the steps in memory up to the next wait, and stores the steps passed, the messages and the new place in one batch. Each statement applies only while the run still stands where it was read, so a message that comes twice moves the run once.
5. **The cron** publishes the runs whose `due_at` has passed, up to 1000 a tick, and those whose lease (10 minutes) ran out because their message was lost.

The first wait counts from when the event was received, as a rule's does. Waits in a row add up exactly. After a message, the next wait counts from that message, or from when its allowed hours open.

Two messages with no wait between them may arrive in either order; the check warns about it.

### Messages

A flow's message is a row in `deliveries`, so claims, retries, receipts and the unsubscribe check are those of a rule (docs/RULES.md). Its id comes from `run_id:step_id`: one step sends a person at most one message. `rule_id` holds the flow's id, and `flow_run_id` and `flow_step_id` mark it. A webhook receives the flow's id and name in `rule`.

Before every send, retries included, `dispatch` looks at the run, not at the flow's status:

| The run                          | Its message                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Active, or came to its end       | Goes out, unless an exit event has happened since (`exit_event_happened`)                                                        |
| Ended by an exit event or a stop | Skipped with that reason: `exit_event_happened`, `flow_off`, `held_too_long`, `merged`, `removed_from_flow` or `version_stopped` |

A message that a condition [found not sent](#asking-about-a-message-and-about-reaching-someone) is skipped as `replaced` at that moment, before it falls due.

Then come its allowed hours, and the checks of a rule's message: channel, address, bounced, unsubscribed, missing value, message cap. A transactional one goes by its kind in two of them (docs/UNSUBSCRIBE.md, "Kind of message"). A skipped message does not end the flow.

Exit events are looked for when they arrive, when a run goes on, and before a send, so the order in which events arrive does not matter.

When two people inside the same flow are merged and it takes a person once at a time, one place stays and the other ends with `merged` (docs/MERGE.md).

### Allowed hours

`"send_hours": { "from": "09:00", "to": "21:00", "time_zone": "Asia/Kolkata" }` on a message step. Off by default. A message that falls due outside them waits until they open, and is then sent; none is skipped for it.

- `from` is the first minute it may go out, `to` the first it may not. `to` before `from` goes over midnight. There are at least 60 minutes between them (`limits.sendHoursMinutes`), so the cron cannot miss them.
- `time_zone` is an IANA name, one for the step.
- **The person's own zone**: `"time_zone_trait": "traits.time_zone"`, optional, names the trait that holds it. The hours are then read in that zone. A person without the trait, or with a value that is no time zone, gets `time_zone`. The trait is read when the message falls due and again when it goes out, so a zone that changed meanwhile counts. Test shows the zone it used.
- Clock changes are followed: 09:00 is 09:00 on the wall before and after. When the clock jumps over the opening time, the hours open at the jump.
- **Every try is held**, retries included. A held message is `scheduled` again with `due_at` and `held_until` at the opening, and that was no attempt. A slow try (`retry_hours`) that falls outside them can so go out later than its 72 hours.
- **At the opening every check runs again**, exit events first. So someone who did what the message asks for overnight gets nothing.
- The next wait counts from the opening, so the message after it neither overtakes it nor comes right behind it.
- A person who came to the end of the flow is out of it, also while its last message is held. They can enter again.
- Many held messages fall due in the same minute. The cron takes 1000 a tick (docs/RULES.md), so a large batch goes out over some minutes.

A rule has no allowed hours: [convert it](#a-rule-becomes-a-flow) to give it some.

### The off switch

Take `flows` out of `PREVIEW_FEATURES` in `wrangler.jsonc` and merge it, which deploys it (docs/DEPLOY.md): the consumer and the cron run no flow query, and flow messages are **held**. They are not sent, not skipped, and not counted in `/health`. Rules go on. Events that arrive meanwhile start no flow, also not later.

On the screens the menu has **Rules** again and `/flows` leads there. What already happened stays readable: messages, events and timelines keep the flow's name, without a link to it. Home counts rules only.

Switched on again, everything held goes on from where it stood. A step or message more than 24 hours late (`limits.flowLateMs`) ends as `held_too_long`, so nobody gets a stale one.

Prefer the switch to a rollback: a Worker from before flows skips each flow message that falls due as `rule_off`, and it is lost.

### D1 calls

A batch counts as one. An `event` message makes at most 11 calls: 9 as a rule, 2 more when another copy of the same event, or a publish, wrote in between. A `run` message makes 4, and at most 7 with a condition about a message or a medium. So a full batch of 50 stays under 600, and D1 allows 1000 on the Free plan. `test/flow-once.test.ts` counts them.

## Tables

No foreign keys, so an older Worker can still remove a product (docs/RETENTION.md).

| Table            | Holds                                                                                                                                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flows`          | Name, status (`draft`, `on`, `finishing`, `off`), the draft and its revision, the live version (`live_version_id`, or `converted_version_id` for one made from a rule), that rule, `tested_at`, and `request_id`, an agent's own id for the flow it made |
| `flow_versions`  | A copy per publish, never changed                                                                                                                                                                                                                        |
| `flow_runs`      | One person in one flow: the version, the wait they are in, the value of the key, `due_at`, the lease, and `active`, `finished` (came to the end) or `ended` with an `exit_reason`                                                                        |
| `flow_holdouts`  | One time a person would have entered and was held out: the event, the value of the key, when. Kept as long as a run, and gone with its person                                                                                                            |
| `flow_run_steps` | The steps a run passed: when, and `done`, or `yes` or `no` for a condition, with what it `found` of messages and mediums. How a message ended is in `deliveries`                                                                                         |

## When something is wrong

- **An event started no flow.** Its `outcomes` say why (docs/EVENTS.md). Nothing recorded for the flow: it was not on, or flows were switched off, when the event arrived, or the rule it replaced had used the event.
- **People do not go on.** `/health` `oldest_overdue_run_seconds` should stay under a minute or two. Worker logs: `queue_flow_failed` for a run or event that failed, `cron_flows_failed` for the cron. A message that failed 5 times is in `catalyst-dlq`; the cron sends a run's message again.
- **A flow stays `finishing`.** Someone is still inside (`people_inside`), a message is still being retried, or the rule it replaced still has messages waiting (`replaces.messages_waiting`).
- **A converted flow did not start for an event.** The rule had used that event before the switch: its message is on the event.
