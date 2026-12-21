import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { decryptString } from '../src/worker/crypto'
import { call, createProduct, signup } from './api'
import {
  type ChannelJson,
  channelRows,
  channelsPath,
  connectWebhook,
  secret,
} from './channels'
import { receiverUrl, startReceiver } from './receiver'

afterEach(() => {
  vi.unstubAllGlobals()
})

async function storedConfig(productId: string, channelId: string) {
  const [row] = await channelRows(productId)
  if (!row || row.id !== channelId) throw new Error('No channel row')
  const opened = await decryptString(env.ENCRYPTION_KEY, row.config_enc, row.id)
  return { row, config: JSON.parse(opened) as Record<string, unknown> }
}

it('T3: the secret is stored only encrypted, no channels response contains it, and an empty secret on edit keeps it', async () => {
  startReceiver(200)
  const { session } = await signup()
  const productId = await createProduct(session)

  // Every response of the channels routes, read as text.
  const texts: string[] = []
  async function keep(response: Response, status: number) {
    const text = await response.text()
    expect(response.status, text).toBe(status)
    texts.push(text)
    return text
  }

  await keep(await call('GET', '/api/channel-kinds', { session }), 200)
  const created = await keep(await connectWebhook(session, productId), 201)
  const channel = (JSON.parse(created) as { channel: ChannelJson }).channel

  // config_enc does not hold the secret, and opens to it.
  const first = await storedConfig(productId, channel.id)
  expect(first.row.config_enc).not.toContain(secret)
  expect(first.row.config_public).not.toContain(secret)
  expect(first.config).toEqual({ url: receiverUrl, secret })

  // The list gives the last 4 characters only.
  const listed = await keep(
    await call('GET', channelsPath(productId), { session }),
    200,
  )
  expect(
    (JSON.parse(listed) as { channels: ChannelJson[] }).channels[0]
      ?.secret_last4,
  ).toEqual({ secret: secret.slice(-4) })

  // An edit with the secret left empty keeps it.
  await keep(
    await call('PATCH', channelsPath(productId, channel.id), {
      session,
      body: { name: 'Renamed', config: { url: receiverUrl, secret: '' } },
    }),
    200,
  )
  const second = await storedConfig(productId, channel.id)
  expect(second.config).toEqual({ url: receiverUrl, secret })
  // Re-encrypted with a fresh IV, still not the plain secret.
  expect(second.row.config_enc).not.toBe(first.row.config_enc)
  expect(second.row.config_enc).not.toContain(secret)

  await keep(
    await call('POST', `${channelsPath(productId, channel.id)}/test`, {
      session,
      body: { message: { text: 'hi' } },
    }),
    200,
  )
  await keep(
    await call('DELETE', channelsPath(productId, channel.id), { session }),
    200,
  )

  expect(texts).toHaveLength(6)
  for (const text of texts) {
    expect(text).not.toContain(secret)
  }
})
