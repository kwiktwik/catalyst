import { afterEach, expect, it, vi } from 'vitest'
import { createProduct, signup } from './api'
import {
  type ChannelJson,
  channelRows,
  connectWebhook,
  listChannels,
  secret,
} from './channels'
import { type Reply, receiverUrl, startReceiver } from './receiver'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('T2: a webhook whose URL answers 2xx to the signed ping is saved with status ok', async () => {
  const receiver = startReceiver(204)
  const { session } = await signup()
  const productId = await createProduct(session)

  const response = await connectWebhook(session, productId)
  expect(response.status).toBe(201)
  const { channel } = (await response.json()) as { channel: ChannelJson }
  expect(channel).toMatchObject({ kind: 'webhook', status: 'ok' })

  // The receiver got exactly one ping, a POST of { "type": "ping" }.
  expect(receiver.received).toHaveLength(1)
  expect(receiver.received[0]?.url).toBe(receiverUrl)
  expect(receiver.received[0]?.method).toBe('POST')
  expect(JSON.parse(receiver.received[0]?.body ?? '')).toEqual({
    type: 'ping',
  })

  const rows = await channelRows(productId)
  expect(rows).toEqual([
    expect.objectContaining({ id: channel.id, status: 'ok', deleted_at: null }),
  ])
  expect(await listChannels(session, productId)).toEqual([
    expect.objectContaining({ id: channel.id, status: 'ok' }),
  ])
})

type Refusal = {
  name: string
  url: string
  reply: Reply
  /** What the sentence must say. */
  says: RegExp
  /** Whether the URL was called at all. */
  pinged: boolean
}

const refusals: Refusal[] = [
  {
    name: 'an http:// URL',
    url: 'http://hooks.example.com/catalyst',
    reply: 200,
    says: /https:\/\//,
    pinged: false,
  },
  {
    name: 'an IP literal',
    url: 'https://127.0.0.1/catalyst',
    reply: 200,
    says: /IP address/i,
    pinged: false,
  },
  {
    name: 'localhost',
    url: 'https://localhost/catalyst',
    reply: 200,
    says: /localhost/i,
    pinged: false,
  },
  {
    name: 'a receiver that never answers',
    url: receiverUrl,
    reply: 'hang',
    says: /did not answer within 10 seconds/i,
    pinged: true,
  },
  {
    name: 'a receiver that answers 500',
    url: receiverUrl,
    reply: 500,
    says: /answered 500/,
    pinged: true,
  },
]

it.each(refusals)(
  'T2: $name is refused with its sentence and no row is saved',
  { timeout: 20_000 },
  async ({ url, reply, says, pinged }) => {
    const receiver = startReceiver(reply)
    const { session } = await signup()
    const productId = await createProduct(session)

    const response = await connectWebhook(session, productId, { url, secret })
    expect(response.status).toBe(422)
    const body = (await response.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('verify_failed')
    expect(body.error.message).toMatch(says)
    // A sentence: starts with a capital and ends with a full stop.
    expect(body.error.message).toMatch(/^[A-Z].*\.$/)

    expect(receiver.received).toHaveLength(pinged ? 1 : 0)
    expect(await channelRows(productId)).toEqual([])
    expect(await listChannels(session, productId)).toEqual([])
  },
)
