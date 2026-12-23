import type { ChannelAdapter, ChannelUpdate } from '../channels'
import type { Bindings } from '../env'

/**
 * Addresses that asked for no more messages (`address_opt_outs`). One row
 * covers every channel of its medium in one product.
 */

type Reply = Extract<ChannelUpdate, { type: 'opt_out' | 'opt_in' }>

function spelling(adapter: ChannelAdapter, raw: string): string | null {
  return adapter.normaliseAddress
    ? adapter.normaliseAddress(raw)
    : raw.trim() || null
}

/** Whether the person at `to` opted out, and when. */
export async function optedOutAt(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  to: string,
): Promise<number | null> {
  const address = spelling(adapter, to)
  if (address === null) return null
  const row = await env.DB.prepare(
    `SELECT changed_at FROM address_opt_outs
     WHERE product_id = ?1 AND medium = ?2 AND address = ?3 AND opted_out = 1`,
  )
    .bind(productId, adapter.medium, address)
    .first<{ changed_at: number }>()
  return row?.changed_at ?? null
}

export async function isOptedOut(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  to: string,
): Promise<boolean> {
  return (await optedOutAt(env, productId, adapter, to)) !== null
}

/** Writes one address's choice, unless a newer one is stored. */
function write(
  env: Bindings,
  productId: string,
  medium: string,
  address: string,
  optedOut: boolean,
  source: 'reply' | 'dashboard',
  at: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO address_opt_outs (product_id, medium, address, opted_out, source, changed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (product_id, medium, address) DO UPDATE SET
       opted_out = excluded.opted_out, source = excluded.source, changed_at = excluded.changed_at
     WHERE excluded.changed_at >= changed_at`,
  ).bind(productId, medium, address, optedOut ? 1 : 0, source, at)
}

/** A person's own switch on the User page: messages are allowed again. */
export async function allowAgain(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  to: string,
  now: number,
): Promise<void> {
  const address = spelling(adapter, to)
  if (address === null) return
  await write(
    env,
    productId,
    adapter.medium,
    address,
    false,
    'dashboard',
    now,
  ).run()
}

/**
 * Stores each reply for the address it came from, and for the address Catalyst
 * sent to when the provider spells it another way or hides it.
 */
export async function applyReplies(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  replies: Reply[],
): Promise<void> {
  // One at a time and in order, so STOP then START in one request ends as START.
  for (const reply of replies) {
    const addresses = new Set<string>()
    if (reply.address) addresses.add(reply.address)
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT to_address FROM deliveries WHERE product_id = ?1 AND provider_address = ?2
       UNION
       SELECT to_address FROM deliveries WHERE product_id = ?1 AND provider_message_id = ?3`,
    )
      .bind(productId, reply.address, reply.providerMessageId)
      .all<{ to_address: string | null }>()
    for (const row of results) {
      const address = row.to_address ? spelling(adapter, row.to_address) : null
      if (address) addresses.add(address)
    }
    if (addresses.size === 0) {
      console.log(
        JSON.stringify({ event: 'reply_unmatched', product_id: productId }),
      )
      continue
    }
    await env.DB.batch(
      [...addresses].map((address) =>
        write(
          env,
          productId,
          adapter.medium,
          address,
          reply.type === 'opt_out',
          'reply',
          reply.at,
        ),
      ),
    )
  }
}
