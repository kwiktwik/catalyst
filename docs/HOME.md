# Home

The first screen of a product. Until its first message went out it shows five steps; after that, the daily view: what needs attention, the last 7 days in numbers, and the latest messages. It is drawn from one call, and nothing about it is stored: each step is read from what is there.

## Where the code is

| Part                                                  | File                                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| The steps, the problems and the totals                | `src/worker/status.ts`                                                                                                                      |
| `GET /api/products/:id/status`, `POST …/sample-event` | `src/worker/api/status.ts`                                                                                                                  |
| Storing an event with the sample mark                 | `storeEvent` in `src/worker/pipeline/process-event.ts`                                                                                      |
| `sample`, `tested_at` and the indexes this reads      | `migrations/0011_home.sql`                                                                                                                  |
| The numbers: 7 days, 24 hours, 20 messages, 10%       | `attention` and `totalsMs` in `src/worker/limits.ts`                                                                                        |
| Screens                                               | `src/client/pages/Home.tsx`, `src/client/home/`                                                                                             |
| Tests                                                 | `test/home-setup.test.ts`, `test/home-attention.test.ts`, `test/flow-screens.test.ts`, `test/e2e/home.spec.ts`, `test/e2e/flow-why.spec.ts` |

## `GET /api/products/:id/status`

Needs the session and a product of the session's account (`404` otherwise).

| Field             | What it is                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `product`         | `{ name }`                                                                                                                                                                                                                                                                                                                                                                      |
| `sending`         | `true` once a message was sent. Home shows the daily view from then on.                                                                                                                                                                                                                                                                                                         |
| `steps`           | The five steps, in order: `{ id, title, done, detail, next }`. `next` is `null` once done, else `{ text, action, other, rule, flow }`. `action` is `{ label, path }`, with `path` below `/products/<id>/`, or `null` when it is done outside the app or waits for an earlier step. `other` is a second way to do it, or `null`. `rule` or `flow` is the one to test or turn on. |
| `can_send_sample` | `true` while no rule and no flow is on.                                                                                                                                                                                                                                                                                                                                         |
| `problems`        | What needs attention: `[{ code, id, text, action }]`.                                                                                                                                                                                                                                                                                                                           |
| `totals`          | `{ sent, delivered, skipped, failed }` of the messages made in the last 7 days. `delivered` counts the sent ones the provider reported.                                                                                                                                                                                                                                         |
| `latest_messages` | The latest 5, as `GET …/deliveries` returns them.                                                                                                                                                                                                                                                                                                                               |

### When a step is done

| Step              | Done when                                                         |
| ----------------- | ----------------------------------------------------------------- |
| `connect_app`     | An event that is not a sample arrived.                            |
| `connect_channel` | A channel is connected and not in error.                          |
| `write_message`   | There is a rule, or a flow with something in one of its messages. |
| `test`            | A rule or flow was tested as it is now (`tested_at`), or is on.   |
| `turn_on`         | A rule or flow is on.                                             |

Only the first step that is not done is open; a person can open another. Home asks again every 4 seconds, so a step ticks by itself. A flow is tested and turned on in its builder, which the buttons of steps 4 and 5 open.

With flows switched off (docs/DEPLOY.md) only rules count here and below.

### Needs attention

| `code`                 | When                                                                                                                                                | Its button opens |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `channel_error`        | A channel is in error. The live rules and flows that cannot send through it are named.                                                              | the channel      |
| `rule_channel_removed` | A live rule's channel was removed, or its kind is no longer registered.                                                                             | the rule         |
| `flow_channel_removed` | The same, for a channel of a live flow's messages.                                                                                                  | the flow         |
| `event_silent`         | The event of a live rule or flow has not arrived for 7 days. One that never arrived counts from the rule's last change, or the flow's last publish. | the rule or flow |
| `messages_stopped`     | At least 20 messages ended in 24 hours and over 10% were skipped or failed for one reason.                                                          | where the fix is |

`messages_stopped` looks at each rule and flow by itself, so a busy one cannot hide a small one, and then at all messages of the product together, for a reason none alone was told about. Messages count by when they ended, so a rule that waits for days is seen too. Some reasons are never told, because a person asked for them: `unless_event_happened`, `rule_off`, `exit_event_happened`, `replaced`, `flow_off`, `removed_from_flow`, `version_stopped` and `frequency_cap`. Bounces count together, whatever the provider said about each. The words are the ones in `src/worker/explain.ts`.

## Step 1 and the agent

The prompt on step 1 is the four-part block of docs/MCP.md, with the setup prompt as its task. **Create key & copy prompt** makes a write key for the server and an agent key with Build access, which the next steps need, and puts both in it. When the agent key cannot be made (10 are active), the write key is still there and the screen links to Agents. Steps 2 to 5 each have their own block behind **Copy for agent**: connect a channel, write a rule, test it, ask to turn it on. Steps 4 and 5 speak of the flow when it is a flow they are about.

## The sample event

**Send a sample event** on step 1 stores one `signed_up` from `sample_user` without any code, so there is something to write and test a rule with. It is offered only while no rule and no flow is on (`409 rule_on` otherwise).

- `events.sample` and `event_names.sample` mark it, and Events shows a **Sample** badge.
- It does not go on the queue, so no rule and no flow ever sees it. It does not tick step 1.
- A real event with the same name clears the mark on the name; a later sample does not bring it back.
- It leaves the person `sample_user` on People. Delete them there like anyone else.

## The daily view

It has **Copy setup prompt** at the top: the same prompt as step 1, without a key, with what the connected channels and the live rules expect.
