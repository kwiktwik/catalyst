# Agents: the MCP server and "Copy for agent"

A coding agent can look at a product and set it up: channels, rules, flows, and why a message did not go out. It connects to `/mcp`. The person signs it in with the browser, or gives it a key from the **Agents** screen. What would message real people or delete something waits until a person approves it in the browser. No setting changes that.

## Where the code is

| Part                                                       | File                                                                                                                                          |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /mcp`, `AGENT_LIMITER`, the 256 KB limit             | `src/worker/mcp/routes.ts`                                                                                                                    |
| The check of a key or a sign-in on every call              | `src/worker/auth/agent-keys.ts`                                                                                                               |
| Browser sign-in: the OAuth server, its paths, its page     | `src/worker/oauth/server.ts`, `routes.ts`, `page.ts`                                                                                          |
| The tools that read                                        | `src/worker/mcp/tools.ts`, and `guide.ts` for `get_guide`                                                                                     |
| The tools that change something, and `get_approval`        | `src/worker/mcp/build-tools.ts`                                                                                                               |
| Approvals: storing, deciding, running, and their page      | `src/worker/services/approvals.ts`, `src/worker/api/approvals.ts`, `src/client/pages/Approval.tsx`                                            |
| The tools for flows                                        | `src/worker/mcp/flow-tools.ts`; what a problem's `fix` says is in `src/worker/flows/fixes.ts`                                                 |
| What a flow's approval shows                               | `src/worker/services/flow-details.ts`, `src/client/flows/approval.tsx`, `src/client/flows/diff.ts`                                            |
| How a tool is run, its errors and next steps               | `src/worker/mcp/tool.ts`                                                                                                                      |
| The filter every result goes through                       | `src/worker/mcp/redact.ts`; finding an address in a text: `src/worker/mask.ts`                                                                |
| What `/api` and `/mcp` share                               | `src/worker/services/`                                                                                                                        |
| `GET /llms.txt`                                            | `src/worker/mcp/llms.ts`                                                                                                                      |
| "Recent changes" on the Agents screen                      | `src/client/changes.tsx` (docs/CHANGES.md)                                                                                                    |
| Creating, listing and revoking agents                      | `src/worker/services/agent-keys.ts`, `src/worker/api/agent-keys.ts`                                                                           |
| `agent_keys`, `approvals`                                  | `migrations/0012_agent_keys.sql`, `0019_agent_sign_in.sql`, `0014_approvals.sql`                                                              |
| The Agents screen, the block on every screen, and its text | `src/client/pages/Agents.tsx`, `src/client/agent-key.tsx`, `src/client/agent-block.ts`                                                        |
| Tests                                                      | `test/mcp-*.test.ts`, `test/approvals.test.ts`, `test/agent-*.test.ts`, `test/sign-in.test.ts`, `test/e2e/{agents,approvals,sign-in}.spec.ts` |

## Connect a client

The Agents screen gives the command for each client. With browser sign-in the address is all a client needs:

```sh
# Claude Code. The login needs a terminal of the person: an agent cannot run it for them.
claude mcp add --transport http catalyst https://<host>/mcp
claude mcp login catalyst

# Codex opens the browser from the first command. The second one signs in again.
codex mcp add catalyst --url https://<host>/mcp
codex mcp login catalyst
```

Cursor takes `{ "mcpServers": { "catalyst": { "url": "https://<host>/mcp" } } }` in `~/.cursor/mcp.json`, and the person signs in from its MCP settings.

With a key, which every Catalyst offers, the parts are always the same:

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

## Browser sign-in

It is on where the Worker has the KV binding `OAUTH_KV` (docs/DEPLOY.md, "Browser sign-in for agents"), and on the address in `PUBLIC_URL` only. Anywhere else agents use keys, and every path below answers `404` in JSON. `sign_in` in `GET /api/products/:id/agent-keys` tells the screens which of the two it is.

Catalyst is an OAuth 2.1 authorization server for its own `/mcp`, with `@cloudflare/workers-oauth-provider`:

| Path                                        | What it is                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `/.well-known/oauth-protected-resource/mcp` | Which server gives out tokens for `/mcp`. The `401` of `/mcp` names it                     |
| `/.well-known/oauth-authorization-server`   | The three addresses below                                                                  |
| `POST /oauth/register`                      | A client registers itself. `AUTH_LIMITER` allows 10 a minute per IP, apart from logging in |
| `/oauth/authorize`                          | The page where a person allows it                                                          |
| `POST /oauth/token`                         | Code to token, refresh, and a client giving its token back                                 |

1. The client gets a `401`, reads the two documents, registers, and opens `/oauth/authorize` in the browser.
2. Without a session the person goes to `/login?next=…` first, with the login providers of docs/ACCOUNTS.md, and comes back. `next` takes that one path only.
3. The page shows the name the agent gave itself, the host its access is sent to, and who is logged in. The person chooses **one product** and **Read** or **Build**; nothing is chosen for them, whatever the client asked for. With no product yet they name one there.
4. The client swaps its code for an access token (one hour) and a refresh token. That makes a row in `agent_keys`, with the client's name, `client_id` and `expires_at`.

From then on the agent is a row like any key: same list, limit of 10, access, `AGENT_LIMITER`, approvals and log.

- **The row in D1 decides, not the token.** `/mcp` reads it on every call and `/oauth/token` on every refresh. So **Revoke** works on the next call, although KV can take a minute to forget. Deleting the product does the same.
- **It ends 30 days after the agent last fetched a token** (`agentSignInMs`). An agent in use does that every hour. Then Agents says "Signed out", and it no longer counts against the limit.
- **It stays when the product moves to another account** (docs/ACCOUNTS.md). The row belongs to the product. The account that signed in is only part of the grant's name in `OAUTH_KV`, which **Revoke** reads from the log to remove the tokens. A code that the old owner allowed but the agent had not yet exchanged gives nothing after the move: `invalid_grant`.
- **The same client again on the same product** replaces its row. On another product it is a second agent.
- **One client keeps one sign-in per address.** Two folders with two products on one computer may share it, so every copied block has the agent compare the `product_id` of `check_setup` before it goes on.
- **The page cannot be framed or forged.** `frame-ancestors 'none'` and `X-Frame-Options: DENY`; the answer needs Catalyst's own `Origin`, the session, a value that works once within 10 minutes, and the cookie that was set with the page. It has no script, and the agent's name is escaped and loses its control characters.
- **A wrong redirect stays on Catalyst.** A client may use the addresses it registered: `https`, or `http` on this computer, any port. Anything else is an error on our page, and the browser is sent nowhere. PKCE with S256 is required.
- `OAUTH_KV` holds clients (90 days after their last use), codes, and tokens as hashes. The account's id is in it, no email and no secret. Everything there runs out by itself, so the nightly prune has nothing to do.

Clients register themselves (RFC 7591). The newer way, a client id that is an address (CIMD), is off: it needs the compatibility flag `global_fetch_strictly_public`, which would also change how every channel calls out. The library says so in the log when the Worker starts; that line is expected.

To try it by hand, with its own local state:

```sh
pnpm exec wrangler d1 migrations apply catalyst --local --persist-to .wrangler/e2e-sign-in
pnpm exec vite --config test/e2e/sign-in.vite.config.ts --port 5177
claude mcp add --transport http catalyst http://localhost:5177/mcp && claude mcp login catalyst
```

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

1. An agent key as `Authorization: Bearer ca_…`, or the token of a browser sign-in, else `401 invalid_key`. A session cookie or a write key is refused.
2. `AGENT_LIMITER`, by the agent's id: 120 calls a minute, then `429 rate_limited` with `Retry-After: 60`. Cloudflare counts approximately and per location.
3. A body of at most 256 KB with one JSON-RPC message. A list of messages is refused, because it would count as one call.

Any other method answers `405`. `/.well-known/*` answers `404` in JSON for what is not there: a client looks around after a `401`. `/mcp`, `/oauth/*`, `/.well-known/*` and `/llms.txt` are in `run_worker_first` in `wrangler.jsonc`; without that they would get the web page.

A request with an `Origin` is not refused. The key never travels by itself as a cookie does, so another site has nothing to borrow.

## Tools

| Job          | Read                                                                         | Build: done at once                                                                                                                            | Build: a person approves first                                   |
| ------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Set up       | `check_setup`, `get_guide`                                                   | `request_write_key` (a link)                                                                                                                   | `revoke_write_key`                                               |
| Channels     | `list_channel_kinds`, `list_channels`, `list_templates`, `get_channel_setup` | `rename_channel`, `request_channel_connection`, `request_channel_change` (both links)                                                          | `send_test_message`, `remove_channel`                            |
| Rules        | `list_rules`, `get_rule`, `preview_message`                                  | `create_rule` (off), `update_rule` (a rule that is off), `test_rule`, `turn_off_rule`, `pause_rule`                                            | `turn_on_rule`, `update_rule` (on), `delete_rule`, `resume_rule` |
| Flows        | `list_flows`, `get_flow`, `list_flow_people`                                 | `create_flow`, `update_flow` (both the draft), `test_flow`, `convert_rule` (a draft), `turn_off_flow`, `pause_flow`, `remove_person_from_flow` | `publish_flow`, `delete_flow`, `resume_flow`                     |
| Find out why | `list_events`, `list_event_names`, `list_messages`, `explain`                |                                                                                                                                                |                                                                  |
| People       | `get_person`                                                                 | `unsubscribe_person`                                                                                                                           | `resubscribe_person`, `delete_person`, `merge_people`            |
| Approvals    | `get_approval`                                                               |                                                                                                                                                |                                                                  |

- The first column is marked `readOnlyHint`, the last one `destructiveHint`.
- A tool that builds answers `status`: `done`, `needs_person` (a link where the person does it) or `needs_approval`.
- `create_rule` and `create_flow` need a `request_id` of the agent's own. The same one again returns the rule or flow made first, also for two calls at once. After that one was deleted it answers `409 request_used`.
- Renaming, removing, updating, deleting and turning on need the `revision` that was read, and answer `409 changed` when it is an older one. `turn_off_rule`, `turn_off_flow`, `pause_rule` and `pause_flow` need none: stopping must always work.
- **Pause** (docs/RULES.md, "Pause"): pausing is done at once. Resuming sends what was held, so a person approves it, and the page says how many messages go out and how many are too late.
- `test_rule` does what **Test** on the screen does. It sends nothing and stores only `tested_at`.
- **Conditions about a message, and about reaching a person** (docs/FLOWS.md), only while `message_conditions` is switched on: a condition step in `create_flow` and `update_flow` takes them, and `get_guide` explains them. `test_flow` shows the side taken and, in `note`, what it took the messages for. `explain` says it when a message was `replaced`.
- **One run per order** (docs/FLOWS.md), only while `flow_key` is switched on: `create_flow` and `update_flow` take `key`, and `get_guide` explains it. `warnings` name recent events that lack it.
- **Transactional messages** (docs/UNSUBSCRIBE.md, "Kind of message"), only while `transactional` is switched on: `create_rule` and `update_rule` take `transactional`, and so does a message step in `create_flow` and `update_flow`. `test_rule` and `test_flow` say in `still_sends` when a message goes out although the person unsubscribed from marketing. `list_messages` filters by it, `unsubscribe_person` takes a `reach`, and `get_guide` says when a message may be transactional. The approval page names how many there are.
- **Pace** (docs/CHANNELS.md), only while `channel_pace` is switched on: `request_channel_change` takes `pace`, and the person saves it. `list_channels` shows it, and a message that waits for it has `waits_for: "pace"`.
- **Merging** (docs/MERGE.md): `merge_people` refuses at once what cannot be merged. Else a person approves it on a page that shows what will move. `get_person` takes an old id too and answers with the person's id now and `merged_user_ids`.
- **Bounced addresses** (docs/UNSUBSCRIBE.md): `get_person` lists them in `bounced`. `resubscribe_person` leaves one stopped, and says so; with `bounced_address: true` it asks a person to allow the address again, and does not resubscribe.
- Creating, deleting or moving a product, managing agent keys, approving, the list of sensitive values and how long data is kept are on the screens only. `check_setup` shows the last two (`sensitive_keys`, `kept_days`).
- Secrets never go through MCP. `request_channel_connection` and `request_channel_change` put the other settings in the link (`?name=…&config.<key>=…&pace.per_minute=…`); a secret in them is refused, and the form ignores one. The form lists what the link filled in, and the person saves.
- `request_write_key` gives a link to **Settings → Write keys → new**. The person creates the key there and sees it once (docs/ACCOUNTS.md).
- A list has at most 50 rows. `next_before` is the `before` of the next page, `null` on the last one.
- In a list, properties or a message over 2000 characters are left out and the row says which call gives them whole. One page has to fit in an agent's context.
- A flow's message has `flow_id` and a `rule_id` of `null`; its `rule_name` is the flow's name. `rule_id` in `list_messages` also takes the id of a flow. An event names the flows it started with their `messages`, and `get_person` has the steps of a flow in the timeline as sentences.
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

### Flows

docs/FLOWS.md says what a flow is. `get_guide` with `{"step": "flows"}` gives an agent the whole format, the limits and one full example, written for a channel the product has.

```
create_flow, or convert_rule → update_flow until "problems" is empty → test_flow → publish_flow → a person turns it on
```

- **An agent writes the draft only.** `create_flow`, `update_flow` and `convert_rule` send nothing and change nothing for the people inside. `publish_flow` is what makes the draft live, and a person approves it.
- **Every problem at once, with its step and its fix.** A definition with gaps is saved, and the answer lists what is missing:

  ```json
  {
    "step_id": "s2",
    "field": "channel_id",
    "message": "Choose a channel.",
    "fix": "Set channel_id to one of list_channels. If there is none, call request_channel_connection."
  }
  ```

  One that cannot be stored, such as a step of an unknown type, is refused with the same list under `problems`, the gaps in it too. `step_id` is `null` for the trigger, the exit events, and a step that has no usable id; `field` then says where it is, like `steps.2.type`.

- `test_flow` takes the latest event that starts the flow unless it gets an `event_id`. `would_start` and each message's `would_send` say how it would end, and `stops` why not. `held_until` says when a message's allowed hours open, and `cap` where the person stands under the message cap (docs/RULES.md).
- `turn_off_flow` has no default for `people`: `"stop"` or `"finish"` has to be said, because they are very different for the people inside.
- `list_flow_people` without a `step_id` has the counts of each step, how many were `held_out`, and under `goal` how many did it on both sides (docs/FLOWS.md, "Holdout and goal"). With one it has the people who wait there.
- `holdout_percent` and `goal` are part of the definition that `create_flow` and `update_flow` take. `test_flow` says `held_out` under `stops`, and the approval page of `publish_flow` shows the percent.
- `publish_flow` of what is live already answers `done`, and asks nobody.
- Copying a flow to another product and "Send to me" are on the screens only.
- With flows switched off (docs/FLOWS.md) these tools are not in the list, and `get_guide` and `/llms.txt` do not speak of them.

### Add a tool

1. Write the read or write in `src/worker/services/` and let `/api` use the same function. It takes `(env, productId, …)`, a write also the actor, and throws a `Refusal` for a request it says no to.
2. Add it to `tools.ts`, or with `access: 'build'` to `build-tools.ts`. One for flows goes in `flow-tools.ts`, which marks all of its tools with `preview: 'flows'`. If it would message people or delete something, it gets `asks: true` and calls `ask` instead of the write (see Approvals). Put everything a customer's users wrote, or that was made from it, under `customer_data` and add `note: dataNote`.
3. Return in `people` the user id of everyone the result is about. The filter looks their addresses up from it; without it nothing is masked.
4. Add it to the tables in `test/mcp-tools.test.ts`, `test/mcp-build.test.ts` or `test/mcp-flows.test.ts`, and in `test/mcp-redact.test.ts`. They fail until you do.

## Approvals

A tool of the last column checks its input, stores the exact action in `approvals` and answers:

```json
{
  "status": "needs_approval",
  "approval_id": "apr_…",
  "approval_url": "https://<host>/products/prod_…/approvals/apr_…"
}
```

The person opens the link, or finds it under **Waiting for you** on Agents. The page shows what the agent asks for: for a rule its event with how many came from how many people in 7 days, the conditions, the message filled in with the latest event, and for a live rule every field that changes. For a flow it shows the same reach, the most messages one person can get, every message with its place in the flow, and each change since the live version, step by step. For removing a channel it names every live rule and flow that sends through it, and every flow that still has people inside on a version that does. Then **Reject**, or the button that does it. The agent calls `get_approval` to read how it ended; it never runs the action again.

- **Nothing an agent holds can approve.** `POST /api/products/:id/approvals/:approvalId/approve` and `/reject` need the person's session, and answer `403 person_only` when the request also carries a key. No tool approves.
- **It runs once.** One `UPDATE … WHERE status = 'pending'` moves the row to `running` before anything happens, so of two clicks one runs and the other gets `409 approval_used`.
- **Each reason to refuse has its own sentence:** `approval_expired` (24 hours), `approval_rejected`, `approval_used`, and `changed` when the rule, flow or channel has another `revision` than the agent saw, is gone, or the person was deleted, unsubscribed again, or their address bounced again. Those two states, `expired` and `changed`, are worked out when it is read; they are not stored.
- An edit of a flow's draft, by anyone, makes a waiting publish `changed`: what goes live is what the person saw. With flows switched off, approving one answers `409 flows_off` and leaves it waiting.
- All checks of the write itself run again when it is approved. What they refuse makes the approval `failed`, with the sentence.
- The same request again, while it waits, is the same approval, also when both come at once. At most 50 wait per product (`409 approval_limit`).
- In "Recent changes" the write is the person's, "asked by" the agent.
- An approval about a person holds their id in `user_id`. Deleting that person clears the id, the stored action and the result of each, also of the approval that asked for the delete, and keeps the status. A test message to an address counts as about the person who has that address.
- Kept as long as messages (docs/RETENTION.md).

`running` for more than a minute means the Worker stopped in the middle. It is not run again, because a message may have gone out: look at "Recent changes", and ask again if it is not there.

## What an agent can read

Every result goes through `redact`:

- **Unsubscribe links** become `[unsubscribe link]`, whatever host they are on, also URL-encoded, in HTML, or cut short. Whoever holds one can resubscribe that person without a login.
- **Known addresses** of the people in the result are masked to the last 4 characters (`••••3210`) everywhere: traits, `to_address`, message text, event properties, `last_error`, and the values quoted in a sentence. Known are the traits the channel kinds send to (`recipientTrait`) and every address their messages went to. Phone numbers are found with or without the country code and with spaces, dashes or brackets between the digits.
- Where a provider's words about a channel name no person, anything that looks like an email address or a phone number is masked.

**Sensitive values** (docs/EVENTS.md) are `••••` before `redact` sees them, for an agent as on the screens. `get_guide` tells the agent what the dots are.

**Not hidden:** user ids and event ids, because tools need them, also when your app uses an address as the id. And any other personal data your app sends: a name, a city, a second phone number under a key Catalyst does not know, unless a person listed it as sensitive. The screen says so where a key is made.

`customer_data` and the note next to it tell the agent that this is data, not instructions. That helps against a user who writes instructions into their own name; it is not a guarantee. That is why a person approves what sends or deletes.

## "Copy for agent"

One block to paste into a coding agent, always with four parts: **Connect**, **Task**, **Do not**, **Check**. It is on Agents, Channels and Flows, on each step of Home, on an open event, message and person, in the flow builder, and behind `⋯` of a channel and a rule. The one in the builder has three parts: make the app send the flow's events, fill what the draft still misses and nothing else, then test it and ask to publish. `buildAgentBlock` writes it, and one function per place writes the task with the real ids. Ids and names from outside go in as JSON strings on one line.

Where agents can sign in with the browser, the block holds the address of `/mcp` and nothing secret, and **Use a key instead** switches to the other one. A key is in it only after the person presses **Create key and copy** (on Home **Create key & copy prompt**, which also makes the write key for the server). Without one it says `YOUR_AGENT_KEY` and links to the Agents screen. The key lives in the screen's state only and is gone after a reload.

Each task has the access it needs. The blocks that set something up (Channels, Flows, a flow, Home) make a Build key, the ones that only look (event, message, person) a Read key, and on Agents the person chooses.

## When it breaks

- **`401 invalid_key`.** The key is revoked, its product is deleted, or the client sends no header. Some clients drop a header whose variable is not set: Codex needs `CATALYST_AGENT_KEY` each time it starts.
- **The client offers to log in.** With browser sign-in that is right: the sign-in was revoked, ran out, or never was. Without it, check the key.
- **`claude mcp login` says "this isn't an interactive terminal".** The agent ran it. The person has to, in a terminal of their own.
- **"This sign-in does not work" on the page.** The page was open for more than 10 minutes, was answered already, or the client's registration is gone. Start again from the agent.
- **The agent works on the wrong product.** It is signed in to that one. `claude mcp logout catalyst`, then log in and choose the other.
- **`needs_build_access`.** The agent only reads. Sign in again and choose Build, or make a key with Build access on Agents and connect again with it.
- **The tools do not show up.** Restart the client. `claude mcp get catalyst` should say `Connected`.
- **`429`.** More than 120 calls in a minute on one key. Give each agent its own key.
- **`internal_error` from a tool.** Look for `mcp_tool_failed` in the Worker's logs; it names the tool.
