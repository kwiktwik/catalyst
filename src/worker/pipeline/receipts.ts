import { z } from 'zod'
import { getChannel } from '../channels'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { notNow } from './not-now'
import { applyReplies } from './replies'

/**
 * What a provider says about a message after it accepted it. The callback route
 * queues receipts on `catalyst-sends` with a short delay, because one can
 * arrive before the send it is about has stored its message id.
 */

const receipt = z.object({
  id: z.string().min(1),
  status: z.enum(['delivered', 'read', 'failed']),
  at: z.number(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  not_now: z.literal(true).optional(),
  route: z.string().optional(),
  opted_out: z.literal(true).optional(),
  address: z.string().nullish(),
})

export const receiptsMessage = z.object({
  type: z.literal('receipts'),
  product_id: z.string().min(1),
  receipts: z.array(receipt),
})

export type Receipt = z.infer<typeof receipt>
export type ReceiptsMessage = z.infer<typeof receiptsMessage>

export async function queueReceipts(
  env: Bindings,
  productId: string,
  receipts: Receipt[],
): Promise<void> {
  for (let at = 0; at < receipts.length; at += limits.receiptsPerMessage) {
    await env.SENDS.send(
      {
        type: 'receipts',
        product_id: productId,
        receipts: receipts.slice(at, at + limits.receiptsPerMessage),
      } satisfies ReceiptsMessage,
      { contentType: 'json', delaySeconds: limits.receiptDelaySeconds },
    )
  }
}

/**
 * Receipts may come twice and in any order, so the earliest time is kept, a
 * read message was also delivered, and a message that arrived cannot fail
 * later. An id with no delivery is another system's message on the same number.
 * A refusal because the person stopped these messages at the provider is also
 * their unsubscribe.
 */
export async function applyReceipts(
  env: Bindings,
  { product_id: productId, receipts }: ReceiptsMessage,
  now: number,
): Promise<void> {
  if (receipts.length === 0) return
  await env.DB.batch(
    receipts.map((item) => {
      if (item.status === 'failed') {
        const reason =
          item.reason ?? 'The provider could not deliver the message.'
        const detail = item.detail ?? null
        if (item.not_now) {
          return notNow(
            env,
            { reason, detail },
            now,
            `product_id = ?4 AND provider_message_id = ?5 AND status = 'sent' AND delivered_at IS NULL`,
            productId,
            item.id,
          )
        }
        return env.DB.prepare(
          `UPDATE deliveries SET status = 'failed', reason = ?3, last_error = ?4, updated_at = ?5
           WHERE product_id = ?1 AND provider_message_id = ?2 AND status = 'sent' AND delivered_at IS NULL`,
        ).bind(productId, item.id, reason, detail, now)
      }
      return env.DB.prepare(
        `UPDATE deliveries SET
           delivered_at = min(coalesce(delivered_at, ?3), ?3),
           read_at = CASE WHEN ?4 = 1 THEN min(coalesce(read_at, ?3), ?3) ELSE read_at END,
           route = CASE WHEN route IS NOT NULL THEN coalesce(?6, route) END,
           updated_at = ?5
         WHERE product_id = ?1 AND provider_message_id = ?2 AND status = 'sent'`,
      ).bind(
        productId,
        item.id,
        item.at,
        item.status === 'read' ? 1 : 0,
        now,
        item.route ?? null,
      )
    }),
  )
  for (const item of receipts) {
    if (item.status === 'failed' && item.opted_out) {
      await applyRefusal(env, productId, item, now)
    }
  }
}

async function applyRefusal(
  env: Bindings,
  productId: string,
  { id, at, address }: Receipt,
  now: number,
): Promise<void> {
  const channel = await env.DB.prepare(
    `SELECT c.kind FROM deliveries d JOIN channels c ON c.id = d.channel_id
     WHERE d.product_id = ?1 AND d.provider_message_id = ?2`,
  )
    .bind(productId, id)
    .first<{ kind: string }>()
  const adapter = channel ? getChannel(channel.kind) : null
  if (!adapter) return
  await applyReplies(
    env,
    productId,
    adapter,
    [
      {
        type: 'opt_out',
        source: 'provider',
        address: address ?? null,
        providerMessageId: id,
        at,
      },
    ],
    now,
  )
}
