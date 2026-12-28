import { z } from 'zod'
import { addressSpelling } from '../addresses'
import { bounceAddress } from '../bounces'
import { getChannel } from '../channels'
import type { Bindings } from '../env'
import { failures } from '../explain'
import { limits } from '../limits'
import { parseObject } from '../rule-check'
import { readSensitive } from '../sensitive'
import { complain } from '../suppressions'
import { notNow } from './not-now'
import { applyReplies } from './replies'

/**
 * What a provider says about a message after it accepted it. The callback route
 * queues receipts on `catalyst-sends` with a short delay, because one can
 * arrive before the send it is about has stored its message id.
 */

const receipt = z.object({
  id: z.string().min(1),
  status: z.enum(['delivered', 'read', 'failed', 'bounced', 'complained']),
  at: z.number(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  not_now: z.literal(true).optional(),
  route: z.string().optional(),
  opted_out: z.literal(true).optional(),
  address: z.string().nullish(),
  temporary: z.literal(true).optional(),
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
 * their unsubscribe. A bounce for good wins over "delivered", whichever comes
 * first: a mail server may take a message and send it back.
 */
export async function applyReceipts(
  env: Bindings,
  { product_id: productId, receipts: received }: ReceiptsMessage,
  now: number,
): Promise<void> {
  const receipts = await withoutSensitive(env, productId, received)
  const aboutAddress = receipts.filter(
    ({ status }) => status === 'bounced' || status === 'complained',
  )
  const others = receipts.filter((item) => !aboutAddress.includes(item))
  if (others.length > 0) await applyStates(env, productId, others, now)
  for (const item of aboutAddress) {
    await applyToAddress(env, productId, item, now)
  }
}

/**
 * The receipts, with dots for the sensitive values of the message each is
 * about: a provider may quote what it was sent, and its words are shown. The
 * values may be gone by then: the event goes before the message does
 * (`prune.ts`), and a trait may have changed since. Then a sentence of ours
 * stands for the words.
 */
async function withoutSensitive(
  env: Bindings,
  productId: string,
  receipts: Receipt[],
): Promise<Receipt[]> {
  const says = ({ reason, detail }: Receipt) => reason || detail
  if (!receipts.some(says)) return receipts
  const sensitive = await readSensitive(env, productId)
  if (sensitive.keys.length === 0) return receipts
  const { results } = await env.DB.prepare(
    `SELECT d.provider_message_id AS id, e.properties,
       CASE WHEN u.updated_at <= d.sent_at THEN u.traits END AS traits
     FROM json_each(?2) one
     CROSS JOIN deliveries d ON d.product_id = ?1 AND d.provider_message_id = one.value
     LEFT JOIN events e ON e.product_id = d.product_id AND e.event_id = d.event_id
     LEFT JOIN profiles u ON u.product_id = d.product_id AND u.user_id = d.user_id`,
  )
    .bind(
      productId,
      JSON.stringify([...new Set(receipts.filter(says).map(({ id }) => id))]),
    )
    .all<{ id: string; properties: string | null; traits: string | null }>()
  const known = (json: string | null | undefined) =>
    json ? parseObject(json) : null
  const fromOf = new Map(results.map((row) => [row.id, row]))
  return receipts.map((item) => {
    if (!says(item)) return item
    const row = fromOf.get(item.id)
    const from = {
      properties: known(row?.properties),
      traits: known(row?.traits),
    }
    const reason = item.reason && sensitive.words(item.reason, from)
    const detail = item.detail && sensitive.words(item.detail, from)
    if (reason === null || detail === null) {
      return {
        ...item,
        reason: failures.wordsWithheld.sentence,
        detail: undefined,
      }
    }
    return { ...item, reason, detail }
  })
}

async function applyStates(
  env: Bindings,
  productId: string,
  receipts: Receipt[],
  now: number,
): Promise<void> {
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

/**
 * A bounce or a complaint: on the message, and on the address it went to. That
 * is the one on the message, so a new address of the person is not touched. A
 * report about a message Catalyst does not know changes nothing: one account at
 * the provider may send for others too. Everything of one report is one batch,
 * so a second run finds all of it or nothing.
 */
async function applyToAddress(
  env: Bindings,
  productId: string,
  item: Receipt,
  now: number,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT d.id, d.reason, d.to_address, d.complained_at, c.kind
     FROM deliveries d JOIN channels c ON c.id = d.channel_id
     WHERE d.product_id = ?1 AND d.provider_message_id = ?2`,
  )
    .bind(productId, item.id)
    .first<{
      id: string
      reason: string | null
      to_address: string | null
      complained_at: number | null
      kind: string
    }>()
  if (!row) return
  if (item.status === 'bounced' && item.temporary) {
    await env.DB.prepare(
      `UPDATE deliveries SET bounced_at = ?2, last_error = ?3, updated_at = ?4
       WHERE id = ?1 AND status = 'sent' AND delivered_at IS NULL`,
    )
      .bind(row.id, item.at, item.reason ?? null, now)
      .run()
    return
  }
  const adapter = getChannel(row.kind)
  const address =
    adapter && row.to_address !== null
      ? addressSpelling(adapter, row.to_address)
      : null
  if (!adapter || address === null) return
  if (item.status === 'complained') {
    if (row.complained_at !== null) return
    await complain(env, productId, adapter, address, row.id, item.at, now)
    return
  }
  // The same report again must not stop an address a person allowed since.
  if (row.reason === 'bounced') return
  await bounceAddress(
    env,
    productId,
    adapter,
    address,
    { deliveryId: row.id, reason: item.reason ?? '', at: item.at },
    now,
  )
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
