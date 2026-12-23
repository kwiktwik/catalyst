import type { Context } from 'hono'
import { Hono } from 'hono'
import { type ChannelAdapter, listChannels } from '../channels'
import { type AppEnv, apiError, isoTime } from '../http'
import { addressOf } from '../pipeline/dispatch'
import { allowAgain, optedOutAt } from '../pipeline/opt-outs'
import { ownProduct } from './own-product'

/** `/api/products/:id/users/:userId/opt-outs…`: mediums whose address of this user asked for no more messages. */

type Reach = { adapter: ChannelAdapter; address: string }

/** One entry per medium the user has an address for. */
async function reachOf(c: Context<AppEnv>, userId: string): Promise<Reach[]> {
  const row = await c.env.DB.prepare(
    'SELECT traits FROM profiles WHERE product_id = ?1 AND user_id = ?2',
  )
    .bind(c.var.productId, userId)
    .first<{ traits: string }>()
  const traits = row ? (JSON.parse(row.traits) as Record<string, unknown>) : {}
  const byMedium = new Map<string, Reach>()
  for (const adapter of listChannels()) {
    if (!adapter.recipientTrait || byMedium.has(adapter.medium)) continue
    const address = addressOf(traits, adapter.recipientTrait)
    if (address) byMedium.set(adapter.medium, { adapter, address })
  }
  return [...byMedium.values()]
}

export const optOutRoutes = new Hono<AppEnv>()
  .get('/users/:userId/opt-outs', ownProduct, async (c) => {
    const reach = await reachOf(c, c.req.param('userId'))
    const found = await Promise.all(
      reach.map(async ({ adapter, address }) => ({
        medium: adapter.medium,
        label: adapter.label,
        address,
        at: await optedOutAt(c.env, c.var.productId, adapter, address),
      })),
    )
    return c.json({
      opt_outs: found.flatMap(({ at, ...item }) =>
        at === null ? [] : [{ ...item, opted_out_at: isoTime(at) }],
      ),
    })
  })
  /** Messages are allowed again: for a reply that was a mistake, or a new consent. */
  .delete('/users/:userId/opt-outs/:medium', ownProduct, async (c) => {
    const reach = await reachOf(c, c.req.param('userId'))
    const match = reach.find(
      (item) => item.adapter.medium === c.req.param('medium'),
    )
    if (!match) {
      return apiError(
        c,
        404,
        'not_found',
        'This user has no address on this medium.',
      )
    }
    await allowAgain(
      c.env,
      c.var.productId,
      match.adapter,
      match.address,
      Date.now(),
    )
    return c.json({ ok: true })
  })
