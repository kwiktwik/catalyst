import { usersWithAddress } from '../addresses'
import type { ChannelAdapter, ChannelUpdate } from '../channels'
import type { Bindings } from '../env'
import { applyReply } from '../suppressions'

/**
 * `STOP` and `START` replies, and the same set at the provider
 * (docs/CHANNELS.md, "Provider callbacks"). A reply names an address, an unsubscribe is per user: this finds the users and
 * writes the same `suppressions` rows as an unsubscribe link.
 */

type Reply = Extract<ChannelUpdate, { type: 'opt_out' | 'opt_in' }>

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
  if (reply.address !== null) {
    for (const userId of await usersWithAddress(
      env,
      productId,
      adapter,
      reply.address,
    )) {
      users.add(userId)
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
  now: number,
): Promise<void> {
  // One at a time and in order, so STOP then START in one request ends as START.
  for (const [index, reply] of replies.entries()) {
    const users = await usersOf(env, productId, adapter, reply)
    // A START may undo the unsubscribe of an address nobody has yet.
    if (
      users.length === 0 &&
      (reply.type === 'opt_out' || reply.address === null)
    ) {
      console.log(
        JSON.stringify({ event: 'reply_unmatched', product_id: productId }),
      )
      continue
    }
    await applyReply(
      env,
      { productId, medium: adapter.medium },
      { userIds: users, address: reply.address },
      reply.type === 'opt_out',
      reply.source ?? 'reply',
      reply.at,
      // The events of one request sort in the order the changes were made.
      now + index,
    )
  }
}
