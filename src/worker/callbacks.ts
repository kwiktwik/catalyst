import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { type ChannelUpdate, getChannel } from './channels'
import { callbackToken, decryptString } from './crypto'
import { type AppEnv, apiError } from './http'
import { limits } from './limits'
import { queueReceipts, type Receipt } from './pipeline/receipts'
import { applyReplies } from './pipeline/replies'

/**
 * `/v1/callbacks/:channelId`: requests a provider makes about messages
 * Catalyst sent. The channel's adapter checks that each is really the
 * provider's; nothing is stored from one it refuses (docs/CHANNELS.md).
 */

type ChannelRow = {
  id: string
  product_id: string
  kind: string
  config_enc: string
  last_callback_at: number | null
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

const sizeLimit = bodyLimit({
  maxSize: limits.callbackBodyBytes,
  onError: (c) => apiError(c, 413, 'body_too_large', 'The body is too large.'),
})

async function receive(c: Context<AppEnv, '/:channelId'>) {
  const now = Date.now()
  const notFound = () =>
    apiError(c, 404, 'not_found', 'There is no channel with this id.')
  const row = await c.env.DB.prepare(
    `SELECT channels.id, product_id, kind, config_enc, last_callback_at FROM channels
     JOIN products ON products.id = channels.product_id AND products.deleted_at IS NULL
     WHERE channels.id = ?1 AND channels.deleted_at IS NULL`,
  )
    .bind(c.req.param('channelId'))
    .first<ChannelRow>()
  const adapter = row ? getChannel(row.kind) : null
  if (!row || !adapter?.callback) return notFound()

  let config: Record<string, unknown>
  try {
    config = parseObject(
      await decryptString(c.env.ENCRYPTION_KEY, row.config_enc, row.id),
    )
  } catch {
    // The provider sends it again later, when the channel may be reconnected.
    return apiError(c, 503, 'config_unreadable', 'Try again later.')
  }
  const { results: peers } = await c.env.DB.prepare(
    `SELECT config_public FROM channels WHERE product_id = ?1 AND kind = ?2 AND deleted_at IS NULL`,
  )
    .bind(row.product_id, row.kind)
    .all<{ config_public: string }>()

  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method
  const result = await adapter.callback.receive({
    method,
    url: new URL(c.req.url),
    headers: c.req.raw.headers,
    body: method === 'GET' ? '' : await c.req.text(),
    config,
    token: await callbackToken(c.env.ENCRYPTION_KEY, row.id),
    peers: peers.map((peer) => parseObject(peer.config_public)),
    now,
  })

  if (result.status === 200 && method !== 'GET') {
    if (
      row.last_callback_at === null ||
      now - row.last_callback_at >= limits.callbackSeenEveryMs
    ) {
      await c.env.DB.prepare(
        'UPDATE channels SET last_callback_at = ?2 WHERE id = ?1',
      )
        .bind(row.id, now)
        .run()
    }
    // A time the provider left out, or one ahead of ours, is now.
    const timed = result.updates.map(
      (update): ChannelUpdate => ({
        ...update,
        at: Number.isFinite(update.at) ? Math.min(update.at, now) : now,
      }),
    )
    const replies = timed.filter((update) => update.type !== 'receipt')
    // An error here answers 500, and the provider sends the request again.
    await applyReplies(c.env, row.product_id, adapter, replies, now)
    const receipts = timed
      .filter((update) => update.type === 'receipt')
      .map((update): Receipt => {
        const { providerMessageId: id, at } = update
        if (update.status === 'complained') {
          return { id, at, status: update.status }
        }
        if (update.status === 'bounced') {
          const { status, reason, temporary } = update
          return { id, at, status, reason, temporary }
        }
        return {
          id,
          at,
          status: update.status,
          reason: update.reason,
          detail: update.detail,
          not_now: update.notNow,
          route: update.route,
          opted_out: update.optedOut,
          address: update.address,
        }
      })
    await queueReceipts(c.env, row.product_id, receipts)
  }
  return c.text(result.body ?? '', result.status, {
    'X-Content-Type-Options': 'nosniff',
  })
}

export const callbackRoutes = new Hono<AppEnv>()
  .get('/:channelId', receive)
  .post('/:channelId', sizeLimit, receive)
