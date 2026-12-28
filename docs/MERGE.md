# Merging two people

A guest browses, gets a reminder, then makes an account: one human, two user ids. A merge says so. "A is the same person as B" leaves one person, **B**, who has what both had, and whatever your app still sends for A is stored for B.

Nothing merges by itself, also not two ids with the same phone or email: families share a phone, and an address is typed wrong. **A merge cannot be undone.** A product that never calls it is as it was.

## Where the code is

| Part                                                       | File                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------- |
| Table `user_merges`, `deliveries.merged`                   | `src/worker/db/schema.ts`, `migrations/0038_user_merges.sql`        |
| The id a person has now, and the ids their rows still have | `src/worker/merges.ts`                                              |
| The merge itself, and what it would move                   | `src/worker/services/merge-people.ts`                               |
| The long part, page by page                                | `src/worker/pipeline/merge.ts`, called from `queue.ts` and the cron |
| Joining the unsubscribes                                   | `joinSuppressions` in `src/worker/suppressions.ts`                  |
| Screens                                                    | `src/client/merge.tsx`, on a person's page and on an approval       |
| Limits                                                     | `merge` in `src/worker/limits.ts`                                   |

## Three ways to merge

**From your server**, where your app links the two ids. The key needs full access (docs/ACCOUNTS.md):

```sh
curl -X POST https://<host>/v1/merge \
  -H "Authorization: Bearer ck_…" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "guest_1", "into_user_id": "u_42"}'
# 200 {"ok":true,"user_id":"u_42","merged_user_id":"guest_1","finished":true}
```

- `202` with `"finished": false`: the two are one person now, and older events and messages are still being moved ("More than 10,000 events").
- **The same call again** changes nothing and answers the same, so a retry is safe.
- **An id Catalyst does not know yet is taken**: its events may still be on the queue.
- `409 merge_loop`: B was merged into A before. `409 already_merged`: A is part of somebody else, whom the message names; merge that one. `400 invalid_into_user_id`: twice the same id. `409 busy`: one of the two kept changing at that moment; send it again.
- When B was itself merged into C, A goes to C, and `user_id` in the answer says so.

**On a person's page**: "Merge into another person…". Type the other user id, read what will move, and confirm. Both people have to exist. `GET /api/products/:id/users/:userId/merge?into_user_id=` is what it shows and `POST` with `{ into_user_id }` does it.

**An agent** asks with `merge_people`, and a person approves (docs/MCP.md). The approval page shows the same as the screen. When either of the two was merged with somebody after the agent asked, the approval is `changed` and cannot be used.

## What becomes of what A had

| What                            | Afterwards                                                                                                                                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Traits                          | B's value wins. A's are kept where B has none.                                                                                                                                                                                                  |
| Unsubscribes                    | If either had one on a medium, the person has it, with the wider reach. That holds for an unsubscribe of A's address too, when the person's address is another one.                                                                             |
| Unsubscribed or bounced address | Stays with the address, as always (docs/UNSUBSCRIBE.md). An address that bounced says nothing about another one.                                                                                                                                |
| Events                          | B's: on the timeline, for exit events, "unless" events and conditions.                                                                                                                                                                          |
| Messages that went out          | B's: on the timeline, and they count for B's message cap, whatever address they went to.                                                                                                                                                        |
| Messages that wait              | Go to B, with B's address and traits as they are when they go out. One that was being sent at that moment is not sent again.                                                                                                                    |
| Places in flows                 | Go on as B's. When both are inside one flow that takes a person once at a time, B's place stays, and A's ends with the reason `merged`; its messages that wait are skipped with it. A flow with a key does that for each value (docs/FLOWS.md). |
| "Not again for", holdouts       | Who entered as A has entered. From now on B's id decides the side. Someone who was on both sides counts on both in the goal's numbers.                                                                                                          |
| An old unsubscribe link of A    | Unsubscribes B.                                                                                                                                                                                                                                 |
| Message events, the log         | Say what was said then, with A's id. Later ones have B's.                                                                                                                                                                                       |

- **Later calls with A** (`track`, `identify`, `unsubscribe`, delete) are about B. So are an event that was on the queue while the merge ran, and a filter by A's id on Events and Messages. A's page leads to B's, which names the ids merged into it.
- **Traits that were on the way.** An event for A that came in before the merge and is stored after it only adds traits B has not. One that comes in after the merge counts like B's own.
- **Deleting either id deletes the person**, all of it (docs/RETENTION.md). That the ids are one person is kept, as the unsubscribes are: an old id must still find those.
- A chain stays flat: with A in B and then B in C, both lead to C.
- When a merge on the screen or by an agent makes B unsubscribed, your server gets `subscription.unsubscribed` (docs/MESSAGE_EVENTS.md). Not after its own call.
- The log has "Merged A into B" for the screen and for an agent, not for the API (docs/CHANGES.md).

## How it works

`user_merges` has one row per old id, with the id it is part of now.

1. **One batch makes them one person.** It stores the row, only if neither profile changed since it was read and neither id was merged meanwhile; else it reads again, up to 5 times. In the same batch go the profile, the unsubscribes, the active places in flows, and the messages that have not gone out. So there is no moment in which half of it counts, and a message can neither get lost nor go twice: its id and its claim stay as they were.
2. **The rest moves in pages of 1000 rows**: events, messages that are over, places in flows that are over, their steps, and holdouts. Each page is one statement that finds its rows itself, so it may stop anywhere and run twice.

Until 2 is done, what decides reads both ids (`idsOfPerson` in `merges.ts`): the cap, exit events, "unless", conditions, "not again for". So a merge that is half moved sends what a finished one would. Only the lists on a screen fill up as rows arrive.

What writes a row for a user asks for the current id in the same statement (`currentId`). A row that was written with A's id a moment before the merge is one of those that move.

**When you add a table with a `user_id`**, add it to `moved` in `pipeline/merge.ts`, or say in this file why its rows keep the old id, and write its rows through `currentId`.

## More than 10,000 events

With up to 10,000 events the rows move within the call. With more, the call answers at once, `202` with `"finished": false`, and a message on `catalyst-events` moves 20 pages and sends the next one. The cron takes up a merge that stood still for a minute, so a lost message or a Worker that died costs a minute. `user_merges.finished_at` is empty until all rows have moved, and B's page says so. It takes minutes at most; look in the logs for a failing `merge` message when it does not end.
