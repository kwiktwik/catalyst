import type { ChannelAdapter, ChannelUpdate } from '../channels'
import type { Bindings } from '../env'
import { applyReply } from '../suppressions'

/**
 * `STOP` and `START` replies (docs/CHANNELS.md, "Provider callbacks"). A reply
 * names an address, an unsubscribe is per user: this finds the users and
 * writes the same `suppressions` rows as an unsubscribe link.
 */

type Reply = Extract<ChannelUpdate, { type: 'opt_out' | 'opt_in' }>

function spelling(adapter: ChannelAdapter, raw: string): string | null {
  return adapter.normaliseAddress
    ? adapter.normaliseAddress(raw)
    : raw.trim() || null
}

/** `expression` in lower case, without what people put between the digits of a phone number. */
function bare(expression: string): string {
  return ['32', '9', '160', '43', '45', '46', '40', '41'].reduce(
    (sql, code) => `replace(${sql}, char(${code}), '')`,
    `lower(CAST(${expression} AS TEXT))`,
  )
}

/**
 * Everyone the reply speaks for: users whose address it came from, however the
 * trait is written, and users Catalyst sent to when the provider spells the
 * address another way or hides it. The first query reads the product's
 * profiles, which is fine for something as rare as a `STOP`.
 */
async function usersOf(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  reply: Reply,
): Promise<string[]> {
  const users = new Set<string>()
  if (reply.address !== null && adapter.recipientTrait) {
    const { results } = await env.DB.prepare(
      `SELECT user_id, CAST(json_extract(traits, ?2) AS TEXT) AS address FROM profiles
       WHERE product_id = ?1 AND ${bare('json_extract(traits, ?2)')} = ${bare('?3')}`,
    )
      .bind(productId, `$."${adapter.recipientTrait}"`, reply.address)
      .all<{ user_id: string; address: string }>()
    for (const row of results) {
      if (spelling(adapter, row.address) === reply.address) {
        users.add(row.user_id)
      }
    }
  }
  const { results } = await env.DB.prepare(
    `SELECT user_id FROM deliveries WHERE product_id = ?1 AND provider_address = ?2
     UNION
     SELECT user_id FROM deliveries WHERE product_id = ?1 AND provider_message_id = ?3`,
  )
    .bind(productId, reply.address, reply.providerMessageId)
    .all<{ user_id: string }>()
  for (const row of results) users.add(row.user_id)
  return [...users]
}

export async function applyReplies(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  replies: Reply[],
): Promise<void> {
  // One at a time and in order, so STOP then START in one request ends as START.
  for (const reply of replies) {
    const users = await usersOf(env, productId, adapter, reply)
    if (users.length === 0) {
      console.log(
        JSON.stringify({ event: 'reply_unmatched', product_id: productId }),
      )
      continue
    }
    await applyReply(
      env,
      { productId, medium: adapter.medium },
      users,
      reply.type === 'opt_out',
      reply.at,
    )
  }
}
