# Screens

How the app a person logs in to is put together. What each screen shows is with its subject: [ACCOUNTS.md](ACCOUNTS.md), [HOME.md](HOME.md), [EVENTS.md](EVENTS.md), [CHANNELS.md](CHANNELS.md), [RULES.md](RULES.md), [FLOWS.md](FLOWS.md), [MCP.md](MCP.md), [CHANGES.md](CHANGES.md), [RETENTION.md](RETENTION.md), [MERGE.md](MERGE.md), [MESSAGE_EVENTS.md](MESSAGE_EVENTS.md).

## Where the code is

| Part                                   | File                                    |
| -------------------------------------- | --------------------------------------- |
| Every address, and the ones that moved | `src/client/App.tsx`                    |
| The menu and the product switcher      | `src/client/pages/Product.tsx`          |
| Colours, type and spacing              | `src/client/styles.css`                 |
| The shared parts                       | `src/client/ui/`, imported from `../ui` |
| One file per screen                    | `src/client/pages/`                     |
| The checks every screen has to pass    | `check` in `test/e2e/screen-check.ts`   |

## Menu and addresses

All under `/products/:productId`. Flows lists the flows and the rules (docs/FLOWS.md). With flows switched off (docs/DEPLOY.md) the menu has **Rules** in that place, `/rules` is the list, and every address below `/flows` goes there: `GET /api/products/:id` answers `preview`, the list of what is on.

| Menu     | Address                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------- |
| Home     | `/home`                                                                                         |
| Flows    | `/flows`, `/flows/new`, `/flows/:flowId`, `/rules/new`, `/rules/:ruleId`, `/rules/:ruleId/test` |
| Messages | `/messages`, `/messages/:deliveryId` (the list with that message open)                          |
| People   | `/people`, `/people/:userId`                                                                    |
| Events   | `/events`                                                                                       |
| Channels | `/channels`, `/channels/new`, `/channels/new/:kind`, `/channels/:channelId/edit`                |
| Agents   | `/agents`, `/approvals/:approvalId` (a request of an agent; only links lead there)              |
| Settings | `/settings`, `/settings/keys`, `/settings/keys/new`                                             |

Two screens have a part for moving a product to another account (docs/ACCOUNTS.md, "Move a product"):

- **Settings → General**, "Move to another account", above "Delete this product": a form with the other email and the product's name, or while an offer waits, who it waits for, until when, and **Cancel the move**.
- **`/products`** lists what is offered to this account above its own products, with **Accept** and **Decline**. Someone with no product yet sees it above the question for a first product's name.

Old addresses go to the new ones and keep their query, so saved links work: `/rules` to `/flows`, `/setup` to `/home`, `/activity` to `/messages`, `/keys` to `/settings/keys`, `/users/:userId` to `/people/:userId`. When you move a screen, add its old address there and to the redirect test.

## Look

- Every colour is a variable in `styles.css`, and each is a Tailwind class (`--color-muted` is `text-muted`). Tailwind's own palette is switched off, so a class like `text-gray-500` does nothing. No screen holds a colour of its own.
- One accent colour, for the main action, links and focus. Green, amber, red and grey (`good`, `warn`, `bad`, `idle`) are only for status.
- One sans-serif family. The mono one is only for ids, event names and code.
- At most one filled (`primary`) button on a screen.
- To give your own deployment another look, change the variables and nothing else. Keep text at a contrast of 4.5:1; the screen tests fail below it.

## Shared parts

| Part                                                          | Use it for                                                                         |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `PageHeader`                                                  | The title, one line about the screen, and its actions                              |
| `Table`                                                       | A list. A `wideOnly` column is left out on a phone; the drawer still shows it      |
| `SearchField`                                                 | A text filter that applies by itself, a moment after the typing stops              |
| `RowMenu`                                                     | A row shows one action; the rest are behind its `⋯`                                |
| `Drawer`, `Details`                                           | The details of a row: from the right, the whole screen on a phone                  |
| `Tabs`                                                        | A few views of one thing; arrow keys move between them                             |
| `AskAgent` (`src/client/agent-key.tsx`)                       | "Copy for agent" on something a person has open (docs/MCP.md)                      |
| `EditConflict`, `useAskOnConflict` (`src/client/changes.tsx`) | Someone else saved first: in an editor, and for one button (docs/CHANGES.md)       |
| `useConfirm`                                                  | A question before something that cannot be undone. Never `window.confirm`          |
| `useToast`                                                    | "Copied", "Rule deleted". An error stays on the screen instead                     |
| `StatusBadge`, `Callout`                                      | A status in one word; a sentence that needs attention                              |
| `SkeletonRows`, `EmptyState`, `ErrorState`, `NoMatches`       | The four states of a list: loading, nothing yet, not readable, filtered to nothing |

An editor is a full page with its own address, not a drawer.

A button on Home passes `state={fromHome}` (`src/client/paths.ts`). The screen it opens reads `useFromHome()` and leads back to Home when it is done.

## Unsaved changes

An editor renders `<UnsavedGuard dirty={…} />` (`src/client/unsaved.tsx`). While `dirty` is true, a link, Back, Forward and **Log out** ask "Leave without saving?", and closing or reloading the tab shows the browser's own question. The rule editor compares the form with what was last saved, so a change that is undone does not ask. An editor that goes to another screen after a save sets `dirty` to false first, inside `flushSync`.

An editor that saves by itself, like the flow builder, also passes `save`: leaving then saves first, and asks only when that fails.

An editor of something that has a `revision` keeps the one its form was filled in from and sends it with the save (docs/CHANGES.md).

## Lists that update by themselves

Spread `live` (`src/client/api.ts`) into a query to ask again every 5 seconds while the tab is visible. An approval and Agents (its keys and requests) do. Home asks every 4 seconds until the first message went out, then every minute. Keep the open row's data in state, not only its id, or read the open one by itself as a message's drawer does: an update can push the row off the list, and its drawer must stay.

A list with **Older** or **More** uses `useLiveList` (`src/client/live-list.tsx`) instead: Messages, Events, "Recent changes" and the people at a step of a flow. One update costs one or two reads however far someone paged down:

- **The first page** is read every 5 seconds, and when the window gets the focus or the connection is back. What it says replaces the rows in its part of the list, so new ones come in and those that left go.
- **The rows below** are read again one page at a time, one every 10 seconds, from the top to the end and around again: with 2 pages each is at most about 10 seconds old, with 20 pages about 3 minutes. An open message is read by itself every 5 seconds.
- **More new rows than a page** since the last update (the tab was hidden, say): up to 5 pages are read to close the gap. When that is not enough, or updates added 500 rows, the list stays as it is and `HeldList` offers **Show the latest**, which starts again from the top. So the reader never loses the place, and never misses rows without being told.
- With only the first page loaded, an update replaces it.

The endpoint has to sort by a time and an id that do not change for a row, and its cursor has to be `<ms>.<id>` (`timeCursor`). `test/e2e/live-lists.spec.ts` covers all of it.

## Checks

`test/e2e/screens.spec.ts` opens every screen empty and filled, at 1280 and 390 pixels wide, with names and ids as long as a customer may make them. On each one: axe finds nothing serious or critical, the page does not scroll sideways, and every link, button and input is inside the screen. It also follows every old address and uses a drawer, a menu and a question by keyboard alone. Add a new screen, drawer or dialog there; those of flows are in `flows.spec.ts` and `flow-why.spec.ts`, the ones with flows switched off in `flows-off.spec.ts`, those of transactional messages in `transactional.spec.ts`, and those of the parts that wait for their switch in `flow-choices.spec.ts` and `pace.spec.ts`. It leaves a picture of each in `test-results/screens/`.

```sh
pnpm exec playwright test screens.spec.ts
```
