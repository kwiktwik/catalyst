import type { Bindings } from '../env'
import { limits } from '../limits'
import { toolText } from './tool'
import { toolsOn } from './tools'

/** `/llms.txt`: what an agent that has no key yet can know. */
export function llmsText(
  env: Pick<Bindings, 'PREVIEW_FEATURES'>,
  origin: string,
): string {
  return `# Catalyst

> Catalyst sends messages to an app's users when things happen in that app. The app sends events; a person writes rules that turn an event into a message on a connected channel.

There are two ways in. Each needs its own key, and a person makes both on ${origin} after logging in. An agent cannot make one.

## /v1: the app's server sends events

Plain HTTP and JSON, no SDK. \`Authorization: Bearer ck_…\`, a write key. It belongs in the server's environment, never in a browser, a mobile app or a repository.

- \`GET ${origin}/v1/ping\`: checks the key and returns \`product_id\`.
- \`POST ${origin}/v1/track\`: one event. \`{"event": "order_paid", "user_id": "u_1", "event_id": "order_paid:o_1", "properties": {}}\`. \`202\` means accepted. The same \`event_id\` twice counts once, so a retry is safe.
- \`POST ${origin}/v1/identify\`: facts about a user. \`{"user_id": "u_1", "traits": {"first_name": "Asha"}}\`. A \`null\` removes one.
- \`POST ${origin}/v1/unsubscribe\` and \`/v1/resubscribe\`: \`{"user_id": "u_1", "medium": "email"}\`.
- A key with limited access may only ping, track, identify and unsubscribe: \`403 key_scope\` for anything else.
- A body is at most ${limits.requestBodyBytes / 1024} KB. Send only events that really happen in the app.

## /mcp: an agent works on a product

MCP over Streamable HTTP at \`${origin}/mcp\`. \`Authorization: Bearer ca_…\`, an agent key: one product, 120 calls a minute. A person creates it on the product's Agents screen, with Read or Build access; the screen also gives the command for each client. What would message real people or delete something waits for that person's approval in the browser.

${toolsOn(env)
  .map((tool) => `- \`${tool.name}\`: ${toolText(tool)}`)
  .join('\n')}

Start with \`check_setup\`. Addresses are masked and unsubscribe links are removed from every result.

## Errors

\`{"error": {"code": "…", "message": "…"}}\`. \`401 invalid_key\`: the key is missing, wrong or revoked. \`429 rate_limited\`: wait a minute.
`
}
