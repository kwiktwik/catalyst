import { env } from 'cloudflare:test'
import { call } from './api'
import { receiverUrl } from './receiver'

/** A signing secret the webhook kind accepts (16 characters or more). */
export const secret = 'whsec_test_0123456789abcdef'

export type ChannelJson = {
  id: string
  kind: string
  name: string
  status: 'ok' | 'error'
  status_reason: string | null
  config: Record<string, unknown>
  secret_last4: Record<string, string>
}

export function channelsPath(productId: string, channelId?: string): string {
  const base = `/api/products/${productId}/channels`
  return channelId ? `${base}/${channelId}` : base
}

export function connectWebhook(
  session: string,
  productId: string,
  config: Record<string, unknown> = { url: receiverUrl, secret },
  name = 'Orders hook',
): Promise<Response> {
  return call('POST', channelsPath(productId), {
    session,
    body: { kind: 'webhook', name, config },
  })
}

export async function connectWebhookOk(
  session: string,
  productId: string,
  config?: Record<string, unknown>,
): Promise<ChannelJson> {
  const response = await connectWebhook(session, productId, config)
  if (response.status !== 201) {
    throw new Error(
      `connect answered ${response.status}: ${await response.text()}`,
    )
  }
  return ((await response.json()) as { channel: ChannelJson }).channel
}

export async function listChannels(
  session: string,
  productId: string,
): Promise<ChannelJson[]> {
  const response = await call('GET', channelsPath(productId), { session })
  if (response.status !== 200) {
    throw new Error(`list answered ${response.status}`)
  }
  return ((await response.json()) as { channels: ChannelJson[] }).channels
}

export type ChannelRowJson = {
  id: string
  kind: string
  name: string
  status: string
  status_reason: string | null
  config_public: string
  config_enc: string
  deleted_at: number | null
}

/** Every `channels` row of a product, removed ones included, read straight from D1. */
export async function channelRows(
  productId: string,
): Promise<ChannelRowJson[]> {
  const { results } = await env.DB.prepare(
    'SELECT id, kind, name, status, status_reason, config_public, config_enc, deleted_at FROM channels WHERE product_id = ? ORDER BY created_at',
  )
    .bind(productId)
    .all<ChannelRowJson>()
  return results
}
