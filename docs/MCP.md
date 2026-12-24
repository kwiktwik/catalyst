# Agents: the MCP server and "Copy for agent"

A coding agent can look at a product and set it up: channels, rules, and why a message did not go out. It connects to `/mcp` with a key a person made on the **Agents** screen. What would message real people or delete something waits until a person approves it in the browser. No setting changes that.

## Where the code is

| Part                                                       | File                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `POST /mcp`, `AGENT_LIMITER`, the 256 KB limit             | `src/worker/mcp/routes.ts`                                                                                    |
| The check of a key on every call                           | `src/worker/auth/agent-keys.ts`                                                                               |
| The tools that read                                        | `src/worker/mcp/tools.ts`, and `guide.ts` for `get_guide`                                                     |
| The tools that change something, and `get_approval`        | `src/worker/mcp/build-tools.ts`                                                                               |
| Approvals: storing, deciding, running, and their page      | `src/worker/services/approvals.ts`, `src/worker/api/approvals.ts`, `src/client/pages/Approval.tsx`            |
| How a tool is run, its errors and next steps               | `src/worker/mcp/tool.ts`                                                                                      |
| The filter every result goes through                       | `src/worker/mcp/redact.ts`                                                                                    |
| What `/api` and `/mcp` share                               | `src/worker/services/`                                                                                        |
| `GET /llms.txt`                                            | `src/worker/mcp/llms.ts`                                                                                      |
| "Recent changes" on the Agents screen                      | `src/client/changes.tsx` (docs/CHANGES.md)                                                                    |
| Creating, listing and revoking keys                        | `src/worker/api/agent-keys.ts`                                                                                |
| `agent_keys`, `approvals`                                  | `migrations/0012_agent_keys.sql`, `migrations/0014_approvals.sql`                                             |
| The Agents screen, the block on every screen, and its text | `src/client/pages/Agents.tsx`, `src/client/agent-key.tsx`, `src/client/agent-block.ts`                        |
| Tests                                                      | `test/mcp-*.test.ts`, `test/approvals.test.ts`, `test/agent-*.test.ts`, `test/e2e/{agents,approvals}.spec.ts` |

## Connect a client

The Agents screen gives the command for each client with the key in it. The parts are always the same:

- URL: `https://<host>/mcp`
- Transport: Streamable HTTP
- Header: `Authorization: Bearer ca_…`

```sh
# Claude Code: kept in ~/.claude.json, for this folder only
claude mcp add --transport http catalyst https://<host>/mcp --header "Authorization: Bearer ca_…"

# Codex: the variable has to be set each time Codex starts
export CATALYST_AGENT_KEY="ca_…"
codex mcp add catalyst --url https://<host>/mcp --bearer-token-env-var CATALYST_AGENT_KEY
```

Cursor reads `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "catalyst": {
      "url": "https://<host>/mcp",
      "headers": { "Authorization": "Bearer ca_…" }
    }
  }
}
```

A client that is already running shows the tools after a restart. When you change a command in `agent-block.ts`, check it against that client's current docs first.

## Agent keys

`GET /api/products/:id/agent-keys`, `POST /api/products/:id/agent-keys` (`name`, `access`), `DELETE /api/products/:id/agent-keys/:agentKeyId` (revoke). They need a person's session: an agent cannot make a key of any kind.

- A key is `ca_` plus 32 random bytes in base64url. Only the create call returns it, in `secret`. D1 keeps its SHA-256 and its last 4 characters.
- It opens one product. No tool takes a product id.
- `access` is `read` or `build`. Every key sees every tool in the list; a Read key that calls a Build tool gets `needs_build_access` with the reason and where a person makes another key. A key's access never changes.
- A product has at most 10 active keys (`409 key_limit`), counted in the insert itself.
- The key is read from D1 on every call and never cached, so a revoked key, or the key of a deleted product, is refused on its next call.
- `last_used_at` is written at most once a minute.
- `agent_keys.product_id` has no foreign key: a Worker from before the table must still be able to prune a product. The nightly prune removes the keys whose product is gone (docs/RETENTION.md).

## `POST /mcp`

It is stateless: no session, and a new server for each request (`createMcpHandler` from `agents/mcp/server`). The checks run in this order:

1. An agent key as `Authorization: Bearer ca_…`, else `401 invalid_key`. A session cookie or a write key is refused.
2. `AGENT_LIMITER`, by the key's id: 120 calls a minute, then `429 rate_limited` with `Retry-After: 60`. Cloudflare counts approximately and per location.
3. A body of at most 256 KB with one JSON-RPC message. A list of messages is refused, because it would count as one call.

Any other method answers `405`. `/.well-known/*` answers `404` in JSON: a client looks there after a `401`, and there is no browser sign-in yet. `/mcp`, `/.well-known/*` and `/llms.txt` are in `run_worker_first` in `wrangler.jsonc`; without that they would get the web page.

A request with an `Origin` is not refused. The key never travels by itself as a cookie does, so another site has nothing to borrow.

## Tools

| Job          | Read                                                                         | Build: done at once                                                                   | Build: a person approves first                    |
| ------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Set up       | `check_setup`, `get_guide`                                                   | `request_write_key` (a link)                                                          | `revoke_write_key`                                |
| Channels     | `list_channel_kinds`, `list_channels`, `list_templates`, `get_channel_setup` | `rename_channel`, `request_channel_connection`, `request_channel_change` (both links) | `send_test_message`, `remove_channel`             |
| Rules        | `list_rules`, `get_rule`, `preview_message`                                  | `create_rule` (off), `update_rule` (a rule that is off), `test_rule`, `turn_off_rule` | `turn_on_rule`, `update_rule` (on), `delete_rule` |
| Find out why | `list_events`, `list_event_names`, `list_messages`, `explain`                |                                                                                       |                                                   |
| People       | `get_person`                                                                 | `unsubscribe_person`                                                                  | `resubscribe_person`, `delete_person`             |
| Approvals    | `get_approval`                                                               |                                                                                       |                                                   |

- The first column is marked `readOnlyHint`, the last one `destructiveHint`.
- A tool that builds answers `status`: `done`, `needs_person` (a link where the person does it) or `needs_approval`.
- `create_rule` needs a `request_id` of the agent's own. The same one again returns the rule made first, also for two calls at once. After that rule was deleted it answers `409 request_used`.
- Renaming, removing, updating, deleting and turning on need the `revision` that was read, and answer `409 changed` when it is an older one. `turn_off_rule` needs none: stopping must always work.
- `test_rule` does what **Test** on the screen does. It sends nothing and stores only `tested_at`.
- Creating or deleting a product, managing agent keys, and approving are on the screens only.
- Secrets never go through MCP. `request_channel_connection` and `request_channel_change` put the other settings in the link (`?name=…&config.<key>=…`); a secret in them is refused, and the form ignores one. The form lists what the link filled in, and the person saves.
- `request_write_key` gives a link to **Settings → Write keys → new**. The person creates the key there and sees it once (docs/ACCOUNTS.md).
- A list has at most 50 rows. `next_before` is the `before` of the next page, `null` on the last one.
- In a list, properties or a message over 2000 characters are left out and the row says which call gives them whole. One page has to fit in an agent's context.
- A flow's message has `flow_id` and a `rule_id` of `null`; its `rule_name` is the flow's name. `rule_id` in `list_messages` also takes the id of a flow. An event names the flows it started with their `messages`, and `get_person` has the steps of a flow in the timeline as sentences. There are no tools that change a flow yet: `check_setup` and `get_guide` give the link to its builder.
- `explain` takes an event id or a message id. The sentence and the fix are the ones of the screen, from `src/worker/explain.ts`. Its times are in UTC.
- `get_channel_setup` does not return the verify token. The person copies it from the channel's page. No tool returns a channel's settings.
- Channel kinds come from the registry. No tool names one.

An error has the code and the sentence `/api` gives, and what to do next:

```json
{
  "error": { "code": "not_found", "message": "There is no rule with this id." },
  "next_step": "Call list_rules for the ids of this product’s rules."
}
```

Something of another product is `not_found`, for every tool.

### Add a tool

1. Write the read or write in `src/worker/services/` and let `/api` use the same function. It takes `(env, productId, …)`, a write also the actor, and throws a `Refusal` for a request it says no to.
2. Add it to `tools.ts`, or with `access: 'build'` to `build-tools.ts`. If it would message people or delete something, it gets `asks: true` and calls `ask` instead of the write (see Approvals). Put everything a customer's users wrote, or that was made from it, under `customer_data` and add `note: dataNote`.
3. Return in `people` the user id of everyone the result is about. The filter looks their addresses up from it; without it nothing is masked.
4. Add it to the tables in `test/mcp-tools.test.ts` or `test/mcp-build.test.ts`, and in `test/mcp-redact.test.ts`. They fail until you do.

## Approvals

A tool of the last column checks its input, stores the exact action in `approvals` and answers:

```json
{
  "status": "needs_approval",
  "approval_id": "apr_…",
  "approval_url": "https://<host>/products/prod_…/approvals/apr_…"
}
```

The person opens the link, or finds it under **Waiting for you** on Agents. The page shows what the agent asks for: for a rule its event with how many came from how many people in 7 days, the conditions, the message filled in with the latest event, and for a live rule every field that changes. Then **Reject**, or the button that does it. The agent calls `get_approval` to read how it ended; it never runs the action again.

- **Nothing an agent holds can approve.** `POST /api/products/:id/approvals/:approvalId/approve` and `/reject` need the person's session, and answer `403 person_only` when the request also carries a key. No tool approves.
- **It runs once.** One `UPDATE … WHERE status = 'pending'` moves the row to `running` before anything happens, so of two clicks one runs and the other gets `409 approval_used`.
- **Each reason to refuse has its own sentence:** `approval_expired` (24 hours), `approval_rejected`, `approval_used`, and `changed` when the rule or channel has another `revision` than the agent saw, is gone, or the person was deleted or unsubscribed again. Those two states, `expired` and `changed`, are worked out when it is read; they are not stored.
- All checks of the write itself run again when it is approved. What they refuse makes the approval `failed`, with the sentence.
- The same request again, while it waits, is the same approval. At most 50 wait per product (`409 approval_limit`).
- In "Recent changes" the write is the person's, "asked by" the agent.
- An approval about a person holds their id in `user_id`. Deleting that person clears the id, the stored action and the result of each, also of the approval that asked for the delete, and keeps the status. A test message to an address counts as about the person who has that address.
- Kept as long as messages (docs/RETENTION.md).

`running` for more than a minute means the Worker stopped in the middle. It is not run again, because a message may have gone out: look at "Recent changes", and ask again if it is not there.

## What an agent can read

Every result goes through `redact`:

- **Unsubscribe links** become `[unsubscribe link]`, whatever host they are on, also URL-encoded, in HTML, or cut short. Whoever holds one can resubscribe that person without a login.
- **Known addresses** of the people in the result are masked to the last 4 characters (`••••3210`) everywhere: traits, `to_address`, message text, event properties, `last_error`, and the values quoted in a sentence. Known are the traits the channel kinds send to (`recipientTrait`) and every address their messages went to. Phone numbers are found with or without the country code and with spaces, dashes or brackets between the digits.
- Where a provider's words about a channel name no person, anything that looks like an email address or a phone number is masked.

**Not hidden:** user ids and event ids, because tools need them, also when your app uses an address as the id. And any other personal data your app sends: a name, a city, a second phone number under a key Catalyst does not know. The screen says so where a key is made.

`customer_data` and the note next to it tell the agent that this is data, not instructions. That helps against a user who writes instructions into their own name; it is not a guarantee. That is why a person approves what sends or deletes.

## "Copy for agent"

One block to paste into a coding agent, always with four parts: **Connect**, **Task**, **Do not**, **Check**. It is on Agents, Channels and Flows, on each step of Home, on an open event, message and person, and behind `⋯` of a channel and a rule. The flow builder has one too, about what the app has to send: agents have no tools for flows yet. `buildAgentBlock` writes it, and one function per place writes the task with the real ids. Ids and names from outside go in as JSON strings on one line.

A key is in it only after the person presses **Create key and copy** (on Home **Create key & copy prompt**, which also makes the write key for the server). Without one it says `YOUR_AGENT_KEY` and links to the Agents screen. The key lives in the screen's state only and is gone after a reload.

Each task has the access it needs. The blocks that set something up (Channels, Flows, Home) make a Build key, the ones that only look (event, message, person, flow) a Read key, and on Agents the person chooses.

## When it breaks

- **`401 invalid_key`.** The key is revoked, its product is deleted, or the client sends no header. Some clients drop a header whose variable is not set: Codex needs `CATALYST_AGENT_KEY` each time it starts.
- **The client offers to log in.** It got a `401` and looked for a sign-in. There is none yet; check the key.
- **`needs_build_access`.** The connected key only reads. Make one with Build access on Agents and connect again with it.
- **The tools do not show up.** Restart the client. `claude mcp get catalyst` should say `Connected`.
- **`429`.** More than 120 calls in a minute on one key. Give each agent its own key.
- **`internal_error` from a tool.** Look for `mcp_tool_failed` in the Worker's logs; it names the tool.
