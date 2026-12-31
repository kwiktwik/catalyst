# Channels

A channel kind is a way to send: `webhook`, `whatsapp_cloud` (WhatsApp), `email_resend` (Email) and `email_cloudflare` (Cloudflare Email). A **channel** is one kind plus one customer's credentials, connected to one product.

Every kind implements one interface. The routes, the screens and the pipeline (docs/RULES.md) read the registry and the fields a kind declares. None of them names a kind. So **adding a kind is one new file and one line**, with no migration, route, screen or pipeline change. A kind that needs more has found a hole in the interface: say so in the PR description and update this document and PRD section 7.

## Where the code is

| Part                                                                  | File                                                                                                 |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| The interface: `Field`, `SendResult`, `EventRow`, `ChannelAdapter`    | `src/worker/channels/types.ts`                                                                       |
| The registry: `registerChannel`, `getChannel(kind)`, `listChannels()` | `src/worker/channels/registry.ts`, exported from `src/worker/channels/index.ts`                      |
| The list of kinds (one import line each)                              | `src/worker/channels/index.ts`                                                                       |
| The `webhook` kind                                                    | `src/worker/channels/webhook.ts`                                                                     |
| The `whatsapp_cloud` kind                                             | `src/worker/channels/whatsapp-cloud.ts`, `whatsapp-cloud-templates.ts`, `whatsapp-cloud-callback.ts` |
| The `email_resend` kind                                               | `src/worker/channels/email-resend.ts`, `email-resend-callback.ts`                                    |
| The `email_cloudflare` kind                                           | `src/worker/channels/email-cloudflare.ts`                                                            |
| What email kinds share: message fields, addresses, unsubscribe footer | `src/worker/channels/email.ts`                                                                       |
| What templates have in common: match, check, preview                  | `src/worker/channels/templates.ts`                                                                   |
| AES-256-GCM, HKDF, HMAC                                               | `src/worker/crypto.ts`                                                                               |
| Table `channels`                                                      | `src/worker/db/schema.ts`, `migrations/0004_channels.sql`                                            |
| Connecting, editing, testing and removing, for `/api` and `/mcp`      | `src/worker/services/channel-writes.ts`                                                              |
| `/api/channel-kinds`, `/api/products/:id/channels…`                   | `src/worker/api/channels.ts`                                                                         |
| The Channels screen and the one generic form                          | `src/client/pages/Channels.tsx`, `src/client/fields.tsx`                                             |
| `/v1/callbacks/:channelId`                                            | `src/worker/callbacks.ts`                                                                            |
| Receipts, and `STOP` replies                                          | `src/worker/pipeline/receipts.ts`, `src/worker/pipeline/replies.ts`                                  |
| The template picker and preview                                       | `src/client/message-editor.tsx`                                                                      |
| Limits (20 channels a product, field sizes, 10 s send timeout)        | `src/worker/limits.ts`                                                                               |

Import channels from `src/worker/channels` (the `index.ts`), never from `registry.ts`: only `index.ts` loads the kind files, so `registry.ts` alone holds no kinds.

## Add a kind

1. Create `src/worker/channels/<kind>.ts`. It exports one `ChannelAdapter` and ends with `registerChannel(<adapter>)`:

   ```ts
   import { registerChannel } from "./registry";
   import type { ChannelAdapter } from "./types";

   export const smsExample: ChannelAdapter = {
     kind: "sms_example",
     medium: "sms",
     label: "Example SMS",
     recipientTrait: "phone",
     idempotent: false,
     configFields: [
       { key: "api_key", label: "API key", type: "secret", required: true },
     ],
     messageFields: [
       {
         key: "body",
         label: "Message",
         type: "textarea",
         required: true,
         templated: "text",
       },
     ],
     async verify(config) {
       // Check formats, then call the provider once with the credentials.
       // Never send a message here.
       if (typeof config.api_key !== "string" || config.api_key.length < 8) {
         return { ok: false, reason: "Paste the whole API key." };
       }
       return { ok: true };
     },
     async send({ to }) {
       // One provider call with signal: AbortSignal.timeout(limits.sendTimeoutMs),
       // its answer mapped to a SendResult (below).
       if (!to) {
         return { ok: false, retryable: false, reason: "No phone number." };
       }
       return { ok: true, providerMessageId: null };
     },
   };

   registerChannel(smsExample);
   ```

2. Add one line to `src/worker/channels/index.ts`, under `// One line per kind.`:

   ```ts
   import "./sms_example";
   ```

3. Add a section for the kind to this document.

A second kind on a medium that is there already should have the same `messageFields` as the first: then a message keeps its text when a rule or a flow step moves from one to the other, in the editors and through the API. For email take them from `src/worker/channels/email.ts`, with the unsubscribe headers and footer.

That is all. `GET /api/channel-kinds` now lists it, the Channels screen offers it under "Connect a channel" and draws its forms, and the routes encrypt, verify and test it. Run `pnpm check` and `pnpm build`.

Connecting is three steps: choose a kind (`/channels/new`), then **What you need and where to find it** (the kind's `setup`) and **Fill in and check** (`/channels/new/<kind>`). Opened from Home, it leads back to Home.

Each channel has a card with its name, kind, Working or the error, when it last sent a rule's message, and Send test (Reconnect when it is in error). Behind `⋯` is **Copy for agent** (the block of docs/MCP.md with the webhook or API contract for that kind) and the rest. These appear once the kind has loaded from `GET /api/channel-kinds`; until then the card says "Loading channel kinds…", or asks for a reload if the list failed.

## The interface

| Member                            | Meaning                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                            | The stable id, stored in `channels.kind`. Lower case with underscores. Never rename it: stored channels point at it.                                                                                                                                                                                                                                                             |
| `medium`                          | What a person unsubscribes from (`whatsapp`, `email`). Two kinds that reach the same inbox share a medium.                                                                                                                                                                                                                                                                       |
| `messagesName`                    | Optional. What the medium's messages are called on the unsubscribe page: `emails` gives "Stop emails from Acme?". Without it the page says "`<medium>` messages".                                                                                                                                                                                                                |
| `label`                           | The name a person reads in the connect list and on each channel.                                                                                                                                                                                                                                                                                                                 |
| `recipientTrait`                  | The profile trait that holds the address (`phone`, `email`), or `null` when the channel sends to one fixed place of the customer's (a webhook). When set, Send test asks for a "to" value, and a user without this trait is skipped with `no_address`.                                                                                                                           |
| `idempotent`                      | `true` only when the provider itself drops a second request with the same delivery id (an idempotency key header, or a client reference it dedupes on). See below.                                                                                                                                                                                                               |
| `routes`                          | Optional. For a kind that can send a message more than one way: each way's key and its name for a person. `send` answers with the `route` it took, and a `receipt` may correct it.                                                                                                                                                                                               |
| `saysNotNow`                      | Optional. `true` when the provider may answer "not now for this person" (`notNow` below). The message then has the input for slow retries.                                                                                                                                                                                                                                       |
| `configFields`                    | The connect form. Each `secret` field is encrypted and never returned; the screen shows its last 4 characters. Every other field is also stored in `config_public` and returned.                                                                                                                                                                                                 |
| `messageFields`                   | The rule's message editor and the Send test form. `templated: 'text'` or `'html'` marks a field rendered with `{{ }}` before `send`; `'html'` escapes the values.                                                                                                                                                                                                                |
| `setup`                           | Optional. What a person needs before the form and where to find it: `[{ need, where, url? }]`, in the order they need it. The connect screen lists it above the form.                                                                                                                                                                                                            |
| `verify(config)`                  | Called on connect and on every edit that sends a config, after the config passed the field checks. Check what you can offline first (formats, lengths), then make one cheap provider call that proves the credentials work. Never send a real message. `{ ok: false, reason }` saves nothing, and `reason` is shown under the form, so write one sentence that says what to fix. |
| `send(input)`                     | One attempt to send one message. It must not retry by itself (retries are rows, PRD section 6) and must finish within `limits.sendTimeoutMs`: pass `AbortSignal.timeout(limits.sendTimeoutMs)` to `fetch`. It returns a `SendResult` and should not throw; a throw is treated as a retryable failure.                                                                            |
| `normaliseAddress(raw)`           | Optional. One spelling per address, so a reply, a test send and the People search find the person however the trait is written. `null` when it is not an address.                                                                                                                                                                                                                |
| `listTemplates(config, message?)` | Optional. For a provider that holds approved templates. See "Templates" below.                                                                                                                                                                                                                                                                                                   |
| `callback`                        | Optional. For a provider that reports deliveries, bounces or replies. See "Provider callbacks" below.                                                                                                                                                                                                                                                                            |

`send` gets:

| Input            | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deliveryId`     | The delivery's id (`dlv_…`, derived from the rule and the event, so a retry has the same id). Send it as the provider's idempotency key when there is one. Send test uses `test_<uuid>`.                                                                                                                                                                                                                                                                                                                      |
| `config`         | The decrypted config, every field, secrets included.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `to`             | The value of `recipientTrait` from the user's profile, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `message`        | The `messageFields` values, already rendered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unsubscribeUrl` | This user's unsubscribe link for the kind's `medium` (docs/UNSUBSCRIBE.md); `null` when `recipientTrait` is `null`. Catalyst checks for an unsubscribe before it calls `send`; the kind's job is to show the link. When the medium has its own way to unsubscribe (email headers) or no other place for the link, add it here. When the message is fixed elsewhere (a WhatsApp template), the rule passes `{{ unsubscribe_url }}` itself and the kind does nothing. Send test gets the link of the test user. |
| `context`        | `product` (`id`, `name`), `rule` (`id`, `name`), `event` (an `EventRow`: `event_id`, `name`, `user_id`, `occurred_at`, `received_at`, `properties`, times as ISO 8601) and `user` (`id`, `traits`).                                                                                                                                                                                                                                                                                                           |

### Map the provider's answer to `SendResult`

- **Sent:** the provider accepted the message. `{ ok: true, providerMessageId }`, with the provider's id when it returns one, else `null`.
- **Retryable** (`retryable: true`): the same request may work later. Timeouts, network errors, `408`, `429` and `5xx`, and a provider's documented "try again" errors. Catalyst retries 1 min, 5 min, 30 min, 2 h, 6 h after, then fails the delivery with `retries_exhausted`.
- **`noAnswer: true`**, with either: the provider did not say what became of the request, so the message may have gone out. A timeout, a network error, `502`, `504`. Then a flow never sends another message in its place (docs/FLOWS.md, "Asking about a message"). A throw or a timeout of `send` counts as this too.
- **Not retryable** (`retryable: false`): the same request will fail again. Validation errors, an unknown template, a bad recipient, any other `4xx`. Put the status code or the provider's own message in `reason`.
- **`channelBroken: true`**, together with `retryable: false`: every later message on this channel will fail too, whoever it is for, until a person fixes the credentials. An expired or revoked token, an account that was closed, an endpoint that is gone. The channel turns to `error` with `reason`, and the screen shows a Reconnect button. Do not set it for a problem with one message or one recipient.
- **`notNow: true`**, together with `retryable: false`: the provider holds this message back from this person for now, and may take it in some hours. With a slow ladder on the message (docs/RULES.md, "Not now") it is tried again; without one the rest of the result decides. A `receipt` that says `failed` can have it too.
- **`optedOut: true`**, together with `retryable: false`: the person told the provider that they want no more of these messages. On a channel with delivery updates on it is their unsubscribe too. A `receipt` that says `failed` can have it, with the `address` when the provider says it.
- **`bounced: true`**, together with `retryable: false` and the reason `bounced`: the provider said at once that the address cannot be delivered to. Nothing more goes to the address (docs/UNSUBSCRIBE.md, "Bounced addresses"), also without delivery updates. Put the provider's words in `detail`.
- `reason` is one sentence a person can act on; it is shown on the screen. `detail` is optional, for the raw provider answer (keep it short, at most a few hundred characters).

### When `idempotent` may be `true`

A send whose outcome is unknown (Catalyst crashed after calling the provider and before storing the answer) is retried only when the adapter is `idempotent`; otherwise it ends as `failed` with `outcome_unknown` (PRD section 6). So set `true` only when a second request with the same `deliveryId` cannot make a second message: the provider dedupes on an idempotency key you send (`Idempotency-Key` on Resend), or the receiver is told to dedupe on it (the webhook's `Idempotency-Key` and `delivery_id`). When in doubt, `false`: one missed message is better than a duplicate.

That rule is about a crash. A timeout that `send` reports as retryable is sent again, whatever `idempotent` says, and so is a `send` that takes longer than `limits.sendTimeoutMs`. A kind that must never send twice stops waiting a little earlier and answers `retryable: false`, `noAnswer: true` and the reason `outcome_unknown` itself, as `email_cloudflare` does.

## Templates

A kind whose provider holds approved templates implements `listTemplates`. The screens and the rule check work from the `ChannelTemplate`s it returns and name no kind:

- `pick` holds the message fields that name the template; `set` holds the fields the template fills by itself; `inputs` are the values a person fills in, each stored at `message[key]` or `message[key][index]`; `parts` is the text of the preview.
- `problem` is one sentence that says why a rule cannot use the template and what to do instead, or `null`.
- `marketing: true` when the provider lists the template as marketing. It is refused for a transactional message (docs/UNSUBSCRIBE.md, "Kind of message").
- A message field with `pickerOnly: true` is not shown in the plain form. Without `templated` it is one that `set` fills.

**On save**, a rule that is on is checked against the live template: it exists, it can be used, every value is there and none is left over. A refusal is `400 invalid_message.<key>` or `invalid_message.<key>.<index>`. An API caller may leave out the `set` fields; Catalyst fills them in. A rule that is off is not checked until it is turned on. When the provider cannot be asked, the rule is saved and the answer has a `warning`.

**When the list cannot be read**, `listTemplates` returns a `TemplateListProblem`: `title` (what is wrong), `next` (the steps to fix it), `action` (`edit_channel` or `retry`, the button shown), `detail` (the provider's own words) and `setup: true` when an optional field was just never filled in. Never return only the provider's error. The person can still type a template's name by hand.

## Provider callbacks

A kind with `callback` gets a public URL per channel, `<PUBLIC_URL>/v1/callbacks/<channel id>`, and a verify token derived from `ENCRYPTION_KEY` and the channel id. Channels → **Delivery updates** shows what they are for (`does`), the URL, the token when the provider wants one (`usesToken`), the adapter's `steps`, and when the last update came.

`receive` must prove that the request is the provider's (a signature over the raw body) before it reads it, and refuse one whose signed time is more than 5 minutes from `now` when the provider signs a time. A body is at most 3 MB. `reportsRead: false` says that the provider never reports a message as read, so a flow cannot ask. It returns `ChannelUpdate`s:

- `receipt` (`delivered`, `read`, `failed`) is put on `catalyst-sends` with a 10 second delay, because it can arrive before the send has stored its message id. It is matched by `provider_message_id` inside the channel's product. `failed` turns a `sent` delivery that never arrived to `failed` with the provider's reason. It is not sent again, unless the receipt has `notNow` and the message a slow ladder.
- `receipt` with `bounced`: the address did not take the message. The message turns to `failed` with the reason `bounced`, also when it was reported as delivered, and nothing more goes to the address (docs/UNSUBSCRIBE.md, "Bounced addresses"). With `temporary` it is only shown on the message.
- `receipt` with `complained`: the person marked the message as spam. That stops everything on the medium for the address (docs/UNSUBSCRIBE.md, "Complaints").
- `opt_out` and `opt_in` are a person's `STOP` and `START`, or with `source: 'provider'` the same set in the provider's own app. They write the same `suppressions` rows as an unsubscribe link, for the kind's medium, in the request (docs/UNSUBSCRIBE.md, "STOP and START replies").

## Pace

A channel can have "at most N a minute" (1 to 1000), "at most N in 24 hours" (1 to 1,000,000), or both. Without one it sends as fast as it can. Set it on the channel's form, or with `PATCH`; an agent makes a link that fills the form in, and a person saves. Setting one needs `channel_pace` in `PREVIEW_FEATURES` (docs/DEPLOY.md); a stored pace holds either way.

- A message over the pace waits in the channel's line: transactional ones first, each kind in the order of their time. It uses no attempt. `GET …/deliveries` and the agent tools say `waits_for: "pace"`.
- One that waited 72 hours for the pace ends as `held_too_long`, with `pace` as its detail, and "Needs attention" names it. That is its own limit, next to the 24 hours of docs/FLOWS.md.
- Every try counts, also one the provider refused. Send test does not count and does not wait.
- A minute is a clock minute. The 24 hours move along in pieces of 10 minutes, and the oldest piece counts whole, so a message may wait up to 10 minutes longer, never go out too early. A new limit per day counts what the channel sent in the 24 hours before it.
- When its turn comes, everything that stops a message is checked again: an unsubscribe, an exit event, a rule that is off, allowed hours, the message cap. The place of one that is stopped then stays unused for that minute.
- A rule that gets another channel takes its waiting messages along. Turned off or deleted, they end as `rule_off`.

The code is `src/worker/pipeline/pace.ts`. `channel_tries` holds the counts, one row per minute and per 10 minutes; `dispatch` adds to them in the batch that starts the try and only when a place is left, so two consumers cannot take the last one together. The line is `paced_on` on `deliveries`, with no `due_at`, so `/health` does not call it late. The cron puts what is due in the line and lets go of as many as there are places.

## Credentials

- `config_enc` holds the whole config as JSON, encrypted with AES-256-GCM. The key is derived from the Worker secret `ENCRYPTION_KEY` with HKDF-SHA256 (info `catalyst:channel-config:v1`). Every value gets a fresh 12-byte IV, stored next to the ciphertext as `v1.<iv base64>.<ciphertext base64>`. The channel id is the additional data, so a value copied to another row does not decrypt.
- `config_public` holds the fields that are not `secret`, as JSON. It is what `/api` returns as `config`.
- No `/api` response contains a secret. `secret_last4` gives the last 4 characters of each stored secret.
- An edit that leaves a `secret` field empty keeps the stored value.
- Losing or changing `ENCRYPTION_KEY` makes every stored config unreadable (docs/DEPLOY.md: keep a copy in the password manager). The list still loads, without the last 4 characters. Send test sends nothing, answers `409 config_unreadable`, and turns the channel to `error` with a Reconnect button. Reconnect with every field typed again, secrets included: nothing stored is kept, so an empty secret is refused.

## The API

All under the session cookie (docs/ACCOUNTS.md). Another account's product or channel, or a removed channel, answers `404`.

| Route                                                 | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/channel-kinds`                              | `{ kinds: [{ kind, label, medium, recipientTrait, configFields, messageFields }] }` for every registered kind; `templates: true` on a kind that lists them, `setup` on a kind that has one.                                                                                                                                                                                                                                                                                                                   |
| `GET /api/products/:id/channels`                      | `{ channels: [{ id, kind, kind_label, name, status, status_reason, pace, config, secret_last4, last_sent_at, created_at, updated_at, revision }] }`, oldest first, removed ones left out.                                                                                                                                                                                                                                                                                                                     |
| `POST /api/products/:id/channels`                     | `{ kind, name, config }`. Checks `config` against `configFields`, then calls `verify`. `201 { channel }` with status `ok`.                                                                                                                                                                                                                                                                                                                                                                                    |
| `PATCH /api/products/:id/channels/:channelId`         | `{ name?, config?, pace?, revision? }`. A name alone renames. `pace` is `{ per_minute, per_day }`, each a number or `null` ("Pace"). A `config` is checked and verified like a connect, an empty secret keeps the stored one, and a passing verify sets status `ok`.                                                                                                                                                                                                                                          |
| `DELETE /api/products/:id/channels/:channelId`        | Sets `deleted_at`. `{ ok: true }`. Takes `?revision=`.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/products/:id/channels/:channelId/test`     | `{ to?, message }`. Calls `send` once with a sample event (`catalyst_test`) and user (`catalyst_test_user`), records no delivery (`409 unsubscribed` first, without a send, when `to` belongs to a person of this product who unsubscribed: docs/UNSUBSCRIBE.md), and returns `{ result, channel }`, where `result` is the `SendResult`. `channelBroken` sets status `error` with the reason; a success sets `ok`. `message` is sent as typed: Send test does not render templates (rules do, docs/RULES.md). |
| `GET /api/products/:id/channels/:channelId/templates` | `{ templates, truncated, manage_url, problem }`, read from the provider now. When the list cannot be read, `templates` is empty and `problem` says why and what to do.                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/products/:id/channels/:channelId/callback`  | `{ url, does, uses_token, token, steps, if_silent, missing, last_received_at }`: what to paste at the provider. `token` is `null` when the provider wants none. `404` for a kind without `callback`.                                                                                                                                                                                                                                                                                                          |

Errors (`{ error: { code, message } }`):

| Status | Code                                                          | When                                                                                                                                               |
| ------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_name`, `invalid_kind`                                | No name, a name over 100 characters, a kind no file registers.                                                                                     |
| `400`  | `invalid_pace`                                                | A limit is not a whole number in its range, or a pace cannot be set here yet.                                                                      |
| `400`  | `invalid_config.<key>`, `invalid_message.<key>`, `invalid_to` | A field is missing, too long (4000 characters, 50 list values), not text, or not one of a select's options. The screen shows it under that field.  |
| `409`  | `changed`                                                     | Edited or removed with a `revision` that is no longer the stored one. The answer says who changed it and when (docs/CHANGES.md).                   |
| `409`  | `channel_limit`                                               | The product already has 20 channels.                                                                                                               |
| `409`  | `kind_unavailable`                                            | The channel's kind is no longer registered (its file was removed).                                                                                 |
| `409`  | `config_unreadable`                                           | Send test on a channel whose stored config no longer opens (`ENCRYPTION_KEY` changed). Nothing was sent; the channel is now `error`. Reconnect it. |
| `409`  | `unsubscribed`                                                | Send test to an address of a person of this product who unsubscribed from the kind's medium. Nothing was sent.                                     |
| `409`  | `address_bounced`                                             | Send test to an address that bounced for good (docs/UNSUBSCRIBE.md, "Bounced addresses"). Nothing was sent.                                        |
| `422`  | `verify_failed`                                               | The adapter's `verify` refused; `message` is its reason. Nothing was saved.                                                                        |

## Kind `webhook`

`src/worker/channels/webhook.ts`, the worked example; the signed POST and the URL rules are in `src/worker/signed-post.ts`. Medium `webhook`, no per-user address, idempotent.

**Config:** `url` and `secret` (at least 16 characters).

**Verify:** refuses a URL that is not `https://`, whose host is an IP address, or that is `localhost` (or `*.localhost`), and a secret under 16 characters. Then it POSTs a signed `{ "type": "ping" }` to the URL and needs a `2xx`. A timeout, a network error or another status is refused with a sentence that says which.

**Message:** `text` (templated, optional).

**Send:** one `POST` to the URL, 10 second timeout, redirects not followed, with:

```
Content-Type: application/json
Idempotency-Key: <delivery id>
X-Catalyst-Timestamp: <unix seconds>
X-Catalyst-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>

{ "delivery_id": "dlv_…", "product_id": "prod_…",
  "rule": { "id": "rule_…", "name": "…" },
  "event": { "event_id": "…", "name": "…", "user_id": "…", "occurred_at": "…", "received_at": "…", "properties": {} },
  "user": { "id": "…", "traits": {} },
  "text": "…" }
```

`text` is `null` when the rule's message has none. The ping has the same headers, with `Idempotency-Key: ping_<uuid>`.

**Result mapping:**

| Answer                                      | `SendResult`                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| `2xx`                                       | sent, `providerMessageId: null`                                               |
| `408`, `429`, `5xx`, timeout, network error | retryable                                                                     |
| `3xx`                                       | not retryable: "answered 302, a redirect; Catalyst does not follow redirects" |
| `401`, `403`, `404`, `410`                  | not retryable, `channelBroken`: the endpoint is gone or rejects the secret    |
| any other status                            | not retryable, the status code in `reason`                                    |

`detail` carries the first 500 characters of the response body.

### Verify the signature on your server

Read the raw body before parsing it. Recompute the HMAC over `timestamp + "." + raw body` with your secret, compare in constant time, and refuse a timestamp more than 5 minutes from your clock (a replayed request). Answer `2xx` quickly; dedupe on `Idempotency-Key` (or `delivery_id`), because a retry sends the same delivery again.

Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verifyCatalyst(rawBody, headers, secret) {
  const timestamp = headers['x-catalyst-timestamp']
  const signature = headers['x-catalyst-signature'] ?? ''
  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
    return false
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
```

A ping (`{ "type": "ping" }`) is signed the same way; answer it `200`.

## Kind `whatsapp_cloud`

`src/worker/channels/whatsapp-cloud.ts`. Label **WhatsApp**, medium `whatsapp`, address trait `phone`, **not** idempotent (Meta has no idempotency key, so a send whose outcome is unknown ends `failed: outcome_unknown` instead of being sent again). It calls Meta's WhatsApp Cloud API on Graph API `v26.0`, the constant `graphApiVersion` at the top of the file.

### What the customer needs from Meta

| Value                                       | Where to find it                                                                                                                                                                                                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A WhatsApp number                           | A WhatsApp Business Account with a phone number on the Cloud API. Meta's free test number works for trying it; it can message only the up to 5 numbers added as test recipients on API Setup.                                                                                                        |
| **Phone number ID**                         | developers.facebook.com → your app → WhatsApp → API Setup, under the "From" number. It is a long number Meta gives the sending number; it is **not** the phone number.                                                                                                                               |
| **Access token**                            | business.facebook.com → Business Settings → Users → System users: add a system user, give it the app and the WhatsApp account, and generate a token with `whatsapp_business_messaging` (and `whatsapp_business_management`). Choose no expiry. The temporary token on API Setup expires in 24 hours. |
| An approved template                        | WhatsApp Manager → Message templates. Catalyst lists and sends templates; it does not create them.                                                                                                                                                                                                   |
| **WhatsApp Business Account ID** (optional) | The same API Setup page. With it a rule picks its template from a list. The token then also needs `whatsapp_business_management`.                                                                                                                                                                    |
| **App secret** (optional)                   | Your app → App settings → Basic. With it Catalyst accepts delivery updates and `STOP` replies.                                                                                                                                                                                                       |
| **More stop words** (optional)              | Replies that also mean stop: your language, or the text of your own opt-out button.                                                                                                                                                                                                                  |
| **Marketing delivery** (optional)           | Off or on. Off by default. See "Marketing delivery" below. It needs the business account ID, and Meta's terms for the Marketing Messages API accepted in WhatsApp Manager.                                                                                                                           |

**Connect** (verify): the phone number ID must be digits. Then Catalyst calls `GET /v26.0/<phone number id>` with the token. Anything but `2xx` is refused with Meta's own message (for example "Error validating access token: Session has expired…") and nothing is saved. No message is sent. With a business account ID it also calls `GET /v26.0/<account id>/phone_numbers`, and refuses an account that cannot be read or that does not have this number.

### Templates and `body_params`

A WhatsApp message a business starts must be a template Meta approved; free text is only allowed inside the 24 hours after the person last wrote to the business, and Catalyst does not send free text. The rule's message has:

| Field           | What to enter                                                                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template_name` | The template's name exactly as WhatsApp Manager shows it, for example `order_shipped`. Meta's built-in `hello_world` has no variables.                                                                  |
| `language`      | The language code of the approved translation, for example `en_US` or `en`. A template approved in `en_US` is not found as `en`.                                                                        |
| `body_params`   | One line per variable of the template **body**, in order: line 1 fills `{{1}}`, line 2 fills `{{2}}`. Each line is a `{{ }}` template (docs/RULES.md). Leave it empty for a template with no variables. |

For a body "Hi {{1}}, your order {{2}} has shipped", the lines `{{ user.traits.first_name }}` and `{{ event.properties.order_id }}` send "Hi Asha, your order 981 has shipped". The number of lines must equal the number of body variables, or Meta refuses the message (`132000`).

Those three fields are what the plain form shows. With the business account ID the picker shows instead, and fills these too:

| Field                                                                 | What it holds                                                                                                                                            |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `body_param_names`                                                    | The names of a template with named variables, in the order of `body_params`.                                                                             |
| `header_type`, `header_param`, `header_param_name`, `header_filename` | `text`, `image`, `video` or `document`; the variable's value or the file's public link; the name of a named variable; a document's file name (optional). |
| `button_slots`, `button_params`                                       | The buttons that take a value, as `<index> url [<name>]` or `<index> copy_code`, and those values in the same order.                                     |

A link button's value is sent percent-encoded, as Meta requires: `New York` goes out as `New%20York`. Only `/` stays, so an ending may be a longer path. Write the value plain: one that is already encoded is encoded twice. A coupon code is sent as typed.

Quick reply and phone buttons need no value. Templates with a carousel, a location header, a limited-time offer, or a flow, catalog or product button are listed as not supported yet. A media link that is not `http(s)://` fails before the call.

### When the templates cannot be read

| Meta's answer                                   | What the person is told                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------- |
| No business account ID in the channel           | Where to copy it from. Not an error.                                    |
| Code `190`, `0`, or `401`                       | The token expired: make a new one and paste it.                         |
| Code `3`, `10`, `200` to `299`                  | The token lacks `whatsapp_business_management` or the account.          |
| A rate limit, `5xx`, a timeout, a network error | Wait and try again.                                                     |
| Anything else                                   | The account ID is wrong, or the token's user was not given the account. |

### Delivery updates and STOP

Channels → **Delivery updates** has the callback URL, the verify token and the steps in the Meta app dashboard; subscribe to the fields `messages` and `user_preferences`. A channel that was set up with `messages` alone goes on as before; add `user_preferences` once to also get the stops people set inside WhatsApp. Meta also needs the app subscribed to the account (`POST /<account id>/subscribed_apps`); do it once if no update arrives. Requests are checked with `X-Hub-Signature-256` and the app secret. Without an app secret all are refused.

A reply counts as stop when the whole text, or the pressed button's text, is `STOP`, `STOP ALL`, `UNSUBSCRIBE`, `OPT OUT`, `STOP PROMOTIONS` or one of the channel's own words. `START`, `UNSTOP`, `SUBSCRIBE` and `OPT IN` undo it. Case and punctuation do not matter. Catalyst sends no answer.

**Stops inside WhatsApp.** A person can stop and resume the marketing messages of a business in WhatsApp itself. Meta posts that as the field `user_preferences`, with `category: "marketing_messages"` and `value: "stop"` or `"resume"`, and Catalyst takes it as an unsubscribe or a subscribe with source `provider` (docs/UNSUBSCRIBE.md). It stops every marketing message of the product on WhatsApp, and leaves the transactional ones (docs/UNSUBSCRIBE.md, "Kind of message"). When Meta hides the number, the person cannot be found; the refusal of the next marketing message (code `131050`, below) then unsubscribes them.

One Meta app has one callback URL. Two numbers of one product can share it. For numbers of different products use one app each, or Meta's callback override per account or number: receipts and replies reach only the product whose channel is in the URL.

### Send

- `to` is the user's `phone` trait, normalised: `+`, spaces, dashes, dots and brackets are removed, so `+91 98000-00000` is sent as `919800000000`. Write numbers with the country code. A number with any other character, or with fewer than 8 or more than 15 digits, ends `failed: invalid_address` without a call to Meta. A user with no `phone` is `skipped: no_address`.
- `POST /v26.0/<phone number id>/messages` with `Authorization: Bearer <token>` and `{ "messaging_product": "whatsapp", "recipient_type": "individual", "to": "<digits>", "type": "template", "template": { "name", "language": { "code" }, "components": [{ "type": "body", "parameters": [{ "type": "text", "text": "…" }] }] } }`. The `components` key is left out when the message has no values. A header and buttons are further components.
- `providerMessageId` is the returned `messages[0].id` (a `wamid.…`). `sent` means Meta accepted the message. Whether it was delivered and read comes later, through the callback. When Meta's `wa_id` is not the number sent to, it is kept in `provider_address`, so a `STOP` from it finds the person.

### Marketing delivery

With **Marketing delivery** on, a template in Meta's marketing category goes to `POST /v26.0/<phone number id>/marketing_messages`, Meta's Marketing Messages API, with the same body. Every other category goes the normal way, to `/messages`.

- **The category** is read from Meta before the send and remembered for 10 minutes, because Meta may move a template to another category at any time. When it cannot be read within 3 seconds the message goes the normal way.
- **A setup error falls back.** On code `131009` (a new template that is not known there yet), `131055` (not allowed for this account or message), `134100` (only marketing), `134101` (the template is still being copied) or `134102` (template or account not eligible) nothing was sent, so the message goes the normal way at once. Every other answer is final or retried as below; after a timeout or an outage Meta may have taken the message, so there is no second call.
- **The way it went** is in `deliveries.route`: `marketing_messages` or `messages`, `null` for a channel with marketing delivery off. The message shows it as "Sent through", and an agent as `sent_through`. Meta may route a marketing message through the Cloud API by itself. Its status update says so (`pricing.category` is `marketing_lite` for the Marketing Messages API and `marketing` for the Cloud API), and corrects the row.

### Result mapping

For codes `132000`, `132001`, `132012`, `132015` and `132016` the reason also says what to do in the rule. Meta answers errors as `{ "error": { "code", "message", "error_data": { "details" } } }`. The error **code** decides first, then the HTTP status. `reason` is Meta's `message`; `detail` is `error_data.details`. Codes from Meta's [error code page](https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes), checked December 2026.

| Answer                                                                                                                                                                                                                        | `SendResult`                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `2xx`                                                                                                                                                                                                                         | sent, `providerMessageId` = `wamid`           |
| Code `0`, `3`, `10`, `190`, `200`–`299`, `131005` (token expired, revoked or missing a permission); `33` (number deleted); `368`, `131031` (account restricted or disabled); or HTTP `401`                                    | not retryable, **`channelBroken`**: Reconnect |
| Code `4`, `80007`, `130429`, `131048`, `131056` (rate and throughput limits); `2`, `131000`, `131016`, `133004` (temporary Meta errors); HTTP `429` or `5xx`; timeout; network error                                          | retryable                                     |
| Code `131026` (cannot be delivered to this number), `132000` (parameter count does not match), `132001` (template or language does not exist), `132012` (parameter format), `132015` (template paused), and every other error | not retryable, Meta's message                 |

Code `131049` ("not delivered to maintain healthy ecosystem engagement") has `notNow`: Meta holds a marketing message back from a person who got many lately. It mostly comes in a status update after Meta took the message. A message with `retry_hours` is then tried again (docs/RULES.md, "Not now"); without, it fails like the other codes.

Code `131050` ("this recipient has chosen to stop receiving marketing messages") has `optedOut`. It mostly comes in a status update too. The message fails with Meta's words, and with delivery updates on the person is unsubscribed with source `provider`.

## Kind `email_resend`

`src/worker/channels/email-resend.ts`. Label **Email**, medium `email`, address trait `email`, idempotent: every send carries `Idempotency-Key: <delivery id>`, and Resend drops a second request with the same key for 24 hours, so a send whose outcome is unknown is retried.

### What the customer needs from Resend

| Value             | Where to find it                                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A verified domain | resend.com → Domains → Add domain, then add the DNS records it shows. Mail is sent only from a verified domain.                           |
| **API key**       | resend.com → API Keys → Create API key. "Sending access" is enough (and safer than "Full access"); restrict it to the domain if you like. |
| **From**          | `Name <address@your-domain>` or `address@your-domain`, on the verified domain.                                                            |
| Reply-to          | Optional. One address replies go to.                                                                                                      |
| Signing secret    | Optional, for "Delivery updates" below. resend.com → Webhooks → the one with this channel's callback URL. It starts with `whsec_`.        |

**Connect** (verify): From must look like `Name <address@domain>` or `address@domain`, and Reply-to, when given, like one address. Then Catalyst calls `GET https://api.resend.com/domains` with the key. `2xx` is ok. `401 restricted_api_key` (a key with sending access only) is also ok: the key is valid. Anything else is refused with Resend's own message (for example "API key is invalid") and nothing is saved. Connect does not check that From is on a verified domain; a send from an unverified domain fails with Resend's message.

### Message

| Field     | What it is                                                                                                                  |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `subject` | Templated text.                                                                                                             |
| `html`    | Templated HTML. Values from `{{ }}` are HTML-escaped (`<b>` arrives as `&lt;b&gt;`); the HTML you write is sent as written. |
| `text`    | Optional templated plain text, for mail apps that do not show HTML. Left out when empty.                                    |

**Unsubscribe** (docs/UNSUBSCRIBE.md): every email that is not transactional carries `List-Unsubscribe: <link>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, so mail apps show their own Unsubscribe button. A footer line with the link is added at the end of `html` (before `</body>` when there is one) and of `text`. To place the link yourself, put `{{ unsubscribe_url }}` in `html`: then no footer is added to either, so put it in `text` too.

### Send

- `to` is the user's `email` trait. A value not shaped like one address ends `failed: invalid_address` without a call to Resend. A user with no `email` is `skipped: no_address`.
- `POST https://api.resend.com/emails` with `Authorization: Bearer <key>`, `Idempotency-Key: <delivery id>` and `{ "from", "to": ["<address>"], "subject", "html", "text"?, "reply_to"?, "headers" }`.
- `providerMessageId` is Resend's `id`. `sent` means Resend accepted the email. What became of it comes later, through the callback.

### Delivery updates

Off until the **Signing secret** is saved on the channel: until then every report is refused with `403`, and emails read "Accepted by the provider, no delivery report". Channels → **Delivery updates** has the callback URL and the steps: add the URL at resend.com → Webhooks with the events below, copy the signing secret, save it here.

A report is taken only with a valid signature over the raw body (`svix-id`, `svix-timestamp`, `svix-signature`; HMAC-SHA256) and a time within 5 minutes of ours, else `403`. Resend tries again for about a day.

| Event                                              | What Catalyst does                                                                                                         |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `email.delivered`                                  | The message reads Delivered.                                                                                               |
| `email.bounced`, `bounce.type` `Permanent`         | The message reads Bounced, with Resend's words. Nothing more goes to the address.                                          |
| `email.bounced`, any other type                    | Shown on the message until it is delivered. Stops nothing: a `Transient` one may be a full mailbox or an automatic answer. |
| `email.suppressed`                                 | As a permanent bounce: Resend did not send it, because the address is on its own list.                                     |
| `email.complained`                                 | The message says that it was marked as spam. Nothing more goes to the address.                                             |
| Any other, like `email.opened` and `email.clicked` | Nothing. Opens and clicks are not recorded.                                                                                |

- A report about an email that Catalyst did not send changes nothing, so one Resend account can serve other systems too.
- Reports come twice and out of order. A bounce for good stays, also when "delivered" comes after it.
- **Resend keeps its own list** of addresses that bounced or complained (Emails → Suppressions). An address that a person allows again in Catalyst has to come off that list too, or the next email comes back as `email.suppressed`.

### Result mapping

Resend answers errors as `{ "statusCode", "name", "message" }`. `reason` is the `message`; `detail` is the `name`. Names from Resend's [error page](https://resend.com/docs/api-reference/errors), checked December 2026.

| Answer                                                                                                                                | `SendResult`                                  |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `2xx`                                                                                                                                 | sent, `providerMessageId` = Resend's `id`     |
| `429` (rate limit, daily or monthly quota), `5xx`, timeout, network error                                                             | retryable                                     |
| `409 concurrent_idempotent_requests` (a request with this delivery id is still in flight at Resend)                                   | retryable; the same key cannot send twice     |
| `401` (key invalid, deleted or missing); `403 restricted_api_key` (key not active), `403 suspended_api_key`, `403 invalid_permission` | not retryable, **`channelBroken`**: Reconnect |
| Any other `4xx`: `403 validation_error` (domain not verified, testing only to your own address), `422` missing or invalid field, …    | not retryable, Resend's message               |

## Kind `email_cloudflare`

`src/worker/channels/email-cloudflare.ts`. Label **Cloudflare Email**, medium `email`, address trait `email`, **not** idempotent. It sends through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) with the customer's own account and token. The medium is the one of `email_resend`, so one unsubscribe, bounce or complaint covers both kinds, and a message moved from one to the other keeps its subject and text.

**Cloudflare allows transactional email only**, checked December 2026: its [FAQ](https://developers.cloudflare.com/email-service/reference/faq/) answers "Can I use Email Service for marketing emails?" with no, and its [terms](https://www.cloudflare.com/service-specific-terms-developer-platform/) allow emails "sent in response to a specific customer interaction". It may limit or suspend an account that sends others. Catalyst does not check what a message is about: send newsletters and offers through another email channel.

### What the customer needs from Cloudflare

| Value                   | Where to find it                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A sending domain        | Cloudflare dashboard → Compute → Email Service → Email Sending, then add the domain. The Workers Paid plan is needed to send to any address; without it only to ones verified there. |
| **Account ID**          | Workers & Pages → Account Details. 32 characters.                                                                                                                                    |
| **API token**           | Manage account → Settings → Account API tokens → Create token, with one permission: Email Sending, Edit.                                                                             |
| **From**                | `Name <address@your-domain>` or `address@your-domain`, on the sending domain.                                                                                                        |
| Reply-to                | Optional. One address replies go to.                                                                                                                                                 |
| Delivery updates secret | Optional, for "Delivery updates" below. The customer makes it up: at least 32 characters, no spaces.                                                                                 |

**Connect** (verify): checks the shape of each value, then calls `GET https://api.cloudflare.com/client/v4/accounts/<account id>/email/sending/limits` with the token. `2xx` is ok. Anything else is refused with what Cloudflare said, and nothing is saved. A token that may only read passes too, and so does a From on another domain: the first send then fails with the reason.

### Message

The fields, the unsubscribe headers and the footer are those of `email_resend`, from the same code: on every email that is not transactional, on none that is. Write `text` too: Cloudflare does not make one from the HTML.

### Send

- `POST https://api.cloudflare.com/client/v4/accounts/<account id>/email/sending/send` with `Authorization: Bearer <token>` and `{ "from", "to": ["<address>"], "subject", "html", "text"?, "reply_to"?, "headers"? }`. `from` is `{ "name", "address" }` when it has a name.
- `providerMessageId` is Cloudflare's `message_id` without its angle brackets.
- **A send with an unknown outcome is never repeated.** The API takes no idempotency key (December 2026), so a second request could be a second email. No answer within 9 seconds, a cut connection, or a `5xx` that is not one of Email Service's own errors ends as `failed: outcome_unknown`. It counts for the message cap, and a flow sends nothing in its place. Look the email up at Cloudflare. With `email_resend` the same send is tried again and arrives once.
- **The daily limit is one for the whole account**, all of its domains and other systems included, and a new account starts low. At the limit Cloudflare answers `429`: Catalyst tries again up to 5 times over about 8.6 hours, then the message ends `failed: retries_exhausted`. To stay under the limit give the channel a pace ("Pace" above). The Cloudflare API also takes at most 1,200 requests in 5 minutes per token.

### Delivery updates

Cloudflare calls no URL. It writes its reports to a [queue](https://developers.cloudflare.com/email-service/reference/event-subscriptions/) in the customer's account, so a small Worker there posts them to Catalyst. Off until the **Delivery updates secret** is saved on the channel: until then every report is refused with `403`. Channels → **Delivery updates** has the callback URL and these steps:

1. Make up the secret and save it in the channel.
2. Create a Worker with this code, and two variables: `CALLBACK_URL`, the callback URL, and `CALLBACK_SECRET`, of the type Secret.

   ```js
   export default {
     async queue(batch, env) {
       const answer = await fetch(env.CALLBACK_URL, {
         method: "POST",
         headers: {
           Authorization: `Bearer ${env.CALLBACK_SECRET}`,
           "Content-Type": "application/json",
         },
         body: JSON.stringify(batch.messages.map((message) => message.body)),
       });
       // Then the queue delivers the batch again.
       if (!answer.ok) throw new Error(`Catalyst answered ${answer.status}`);
     },
   };
   ```

3. Create a queue with this Worker as its consumer, 100 retries, and a retry delay of 300 seconds.
4. On the queue, Subscriptions → Subscribe to events: Email Sending, the domain of From, all events.

When Catalyst itself runs in the same Cloudflare zone as that Worker, a plain `fetch` between the two does not arrive: give the Worker the compatibility flag `global_fetch_strictly_public`.

A report is taken only with `Authorization: Bearer <the secret>`, else `403`. The body is a JSON array of events, else `400`.

| Event (`cf.email.sending.message.…`) | What Catalyst does                                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `delivered`                          | The message reads Delivered.                                                                                          |
| `deferred`                           | Shown on the message until it is delivered. Cloudflare goes on trying.                                                |
| `bounced`, `bounce.type` `hard`      | The message reads Bounced, with the words of the mail server. Nothing more goes to the address, on any email channel. |
| `bounced`, `bounce.type` `soft`      | The message failed, with those words: Cloudflare gave up. The address is not stopped.                                 |
| `failed`, `rejected`                 | The message failed, with the reason. The address is not stopped, also when it is on Cloudflare's own list.            |
| `complained`                         | The message says that it was marked as spam. Nothing more goes to the address, on any email channel.                  |

- A report about an email that Catalyst did not send changes nothing, so other systems can use the same domain.
- Reports come twice and out of order. A bounce for good stays, also when "delivered" comes after it.
- An answer to a send may name the bounce at once. That stops the address too, with or without delivery updates.
- **Cloudflare keeps its own list** (Email Sending → Suppressions). It also holds addresses for a day after a soft bounce, and ones a person added, so an address on it does not count as bounced here. An address that a person allows again in Catalyst has to come off that list too.

### Result mapping

Cloudflare answers errors as `{ "success": false, "errors": [{ "code", "message" }] }`. The `message` is a name with `email.sending.error.` before it, left out below. `reason` is a sentence for it, `detail` the full name. Names from its [REST API page](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/), checked December 2026.

| Answer                                                                                                                              | `SendResult`                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `2xx`                                                                                                                               | sent, `providerMessageId` = `message_id`               |
| `2xx` with the address in `permanent_bounces`                                                                                       | not retryable, **`bounced`**: the address is stopped   |
| `2xx` with the address in `suppressed_recipients`; `400 email.recipient_suppressed`                                                 | not retryable, the address is on Cloudflare's own list |
| `429` (rate limit, daily limit), `500 internal_server`, `503 authentication.upstream`, `409 email.sending_not_ready` (domain setup) | retryable: Cloudflare says that no email was sent      |
| Any other `5xx`, timeout, network error                                                                                             | not retryable, `outcome_unknown`: it may have gone out |
| `403 email.recipient_plan_restricted` (Workers Free plan)                                                                           | not retryable                                          |
| `401`; Any other `403`: the token, its permission, the account, sending switched off, the domain of From                            | not retryable, **`channelBroken`**: Reconnect          |
| Any other `4xx`: `email.too_big`, `email.invalid`, `invalid_request_schema`, …                                                      | not retryable                                          |
