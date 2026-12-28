import type { Bindings } from '../env'
import { limits } from '../limits'
import { previewOn } from '../preview'
import { toolText } from './tool'
import { toolsOn } from './tools'

/** `/llms.txt`: what an agent that has no key yet can know. */
export function llmsText(
  env: Pick<Bindings, 'PREVIEW_FEATURES'>,
  origin: string,
  /** An agent can sign in with the browser here. */
  signIn: boolean,
): string {
  return `# Catalyst

> Catalyst sends messages to an app's users when things happen in that app. The app sends events; a person writes rules that turn an event into a message on a connected channel.

There are two ways in, and a person opens both on ${origin} after logging in. An agent cannot make a key.

## /v1: the app's server sends events

Plain HTTP and JSON, no SDK. \`Authorization: Bearer ck_…\`, a write key. It belongs in the server's environment, never in a browser, a mobile app or a repository.

- \`GET ${origin}/v1/ping\`: checks the key and returns \`product_id\`.
- \`POST ${origin}/v1/track\`: one event. \`{"event": "order_paid", "user_id": "u_1", "event_id": "order_paid:o_1", "properties": {}}\`. \`202\` means accepted. The same \`event_id\` twice counts once, so a retry is safe.
- \`POST ${origin}/v1/track/batch\`: up to ${limits.eventBatch.items} of them in one call, \`{"events": [ … ]}\`, for a job that has many at once. Each is answered by itself in \`results\`: \`202\` also when some were refused, so read \`refused\`.
- \`POST ${origin}/v1/identify\`: facts about a user. \`{"user_id": "u_1", "traits": {"first_name": "Asha"}}\`. A \`null\` removes one.
- \`GET ${origin}/v1/message-events?since=2026-12-19T08:30:00Z\`: what became of messages, of the last ${limits.messageEvents.keptDays} days, for a server that missed the posts to its URL. \`{"events", "next_after", "more"}\`; go on with \`?after=<next_after>\`. Needs a key with full access and a URL for message events in Settings.
- \`POST ${origin}/v1/unsubscribe\` and \`/v1/resubscribe\`: \`{"user_id": "u_1", "medium": "email"}\`, or \`{"addresses": ["asha@example.com"], "medium": "email"}\` for up to ${limits.addressBatch.items} addresses, also of people the app has not sent yet.${
    previewOn(env, 'transactional')
      ? ' An unsubscribe stops marketing; with `"reach": "everything"` it stops transactional messages, like an order confirmation, too.'
      : ''
  }
- \`POST ${origin}/v1/merge\`: two user ids are one person, like a guest who made an account. \`{"user_id": "guest_1", "into_user_id": "u_1"}\`. What the first had goes to the second, for good, and so do its later events. \`202\` when the older events are still moving. Needs a key with full access.
- What became of each message comes to a URL of the app's server, signed, once a person sets one in Settings: \`message.sent\`, \`message.delivered\`, \`message.read\`, \`message.failed\` and \`message.skipped\`. So does \`subscription.unsubscribed\` and \`subscription.resubscribed\` when a person, the provider or an agent changes who gets messages, or an address bounces for good or marks a message as spam, not for your own API calls. The same \`id\` twice is a repeat.
- A key with limited access may only ping, track, identify and unsubscribe: \`403 key_scope\` for anything else.
- A body is at most ${limits.requestBodyBytes / 1024} KB, a list of addresses ${limits.addressBatch.bodyBytes / 1024} KB, a list of events ${limits.eventBatch.bodyBytes / 1024} KB. Send only events that really happen in the app.

## /mcp: an agent works on a product

MCP over Streamable HTTP at \`${origin}/mcp\`: one product, 120 calls a minute. ${
    signIn
      ? 'Add that address alone to a client that can sign in (OAuth). It opens the browser, where the person logs in and chooses the product and Read or Build access. Without a browser, send'
      : 'Send'
  } \`Authorization: Bearer ca_…\`, an agent key. A person creates it on the product's Agents screen, with Read or Build access; the screen also gives the command for each client. What would message real people or delete something waits for that person's approval in the browser.

${toolsOn(env)
  .map((tool) => `- \`${tool.name}\`: ${toolText(tool)}`)
  .join('\n')}

Start with \`check_setup\`. Addresses are masked and unsubscribe links are removed from every result, and a value the person listed as sensitive reads ••••.

## Errors

\`{"error": {"code": "…", "message": "…"}}\`. \`401 invalid_key\`: the key is missing, wrong or revoked. \`429 rate_limited\`: wait a minute.
`
}
