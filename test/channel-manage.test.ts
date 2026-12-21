import { afterEach, expect, it, vi } from 'vitest'
import { call, createProduct, signup } from './api'
import {
  channelRows,
  channelsPath,
  connectWebhook,
  connectWebhookOk,
  listChannels,
  secret,
} from './channels'
import { receiverUrl, startReceiver } from './receiver'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('T6: a channel can be renamed, edited and removed; a removed one leaves the list', async () => {
  const receiver = startReceiver(200)
  const { session } = await signup()
  const productId = await createProduct(session)
  const channel = await connectWebhookOk(session, productId)
  receiver.received.length = 0

  const renamed = await call('PATCH', channelsPath(productId, channel.id), {
    session,
    body: { name: 'Billing hook' },
  })
  expect(renamed.status).toBe(200)
  // A rename alone calls nobody.
  expect(receiver.received).toHaveLength(0)
  expect(await listChannels(session, productId)).toEqual([
    expect.objectContaining({ id: channel.id, name: 'Billing hook' }),
  ])

  const newUrl = 'https://other.example.com/hook'
  const edited = await call('PATCH', channelsPath(productId, channel.id), {
    session,
    body: { config: { url: newUrl, secret: '' } },
  })
  expect(edited.status).toBe(200)
  // The edit was verified against the new URL.
  expect(receiver.received.map((request) => request.url)).toEqual([newUrl])
  expect(await listChannels(session, productId)).toEqual([
    expect.objectContaining({
      id: channel.id,
      name: 'Billing hook',
      config: { url: newUrl },
      status: 'ok',
    }),
  ])

  const removed = await call('DELETE', channelsPath(productId, channel.id), {
    session,
  })
  expect(removed.status).toBe(200)
  expect(await listChannels(session, productId)).toEqual([])
  const [row] = await channelRows(productId)
  expect(row?.id).toBe(channel.id)
  expect(row?.deleted_at).toEqual(expect.any(Number))

  // A removed channel answers 404 from then on.
  const again = await call('PATCH', channelsPath(productId, channel.id), {
    session,
    body: { name: 'Back' },
  })
  expect(again.status).toBe(404)
})

it('T6: the 21st channel on one product is refused with a sentence', async () => {
  const receiver = startReceiver(200)
  const { session } = await signup()
  const productId = await createProduct(session)
  for (let i = 0; i < 20; i++) {
    await connectWebhookOk(session, productId)
  }
  receiver.received.length = 0

  const response = await connectWebhook(session, productId)
  expect(response.status).toBe(409)
  const body = (await response.json()) as {
    error: { code: string; message: string }
  }
  expect(body.error.code).toBe('channel_limit')
  expect(body.error.message).toMatch(/^[A-Z].*20 channels.*\.$/)
  // Refused before the URL is pinged, and nothing saved.
  expect(receiver.received).toHaveLength(0)
  expect(await channelRows(productId)).toHaveLength(20)

  // Removing one frees a place.
  const [first] = await listChannels(session, productId)
  if (!first) throw new Error('no channel')
  await call('DELETE', channelsPath(productId, first.id), { session })
  expect((await connectWebhook(session, productId)).status).toBe(201)
})

it("T6: account B gets 404 on every route of account A's channel", async () => {
  startReceiver(200)
  const a = await signup()
  const b = await signup()
  const productId = await createProduct(a.session, 'A shop')
  const channel = await connectWebhookOk(a.session, productId)
  // B's own product does not open A's channel either.
  const bProduct = await createProduct(b.session, 'B shop')

  const calls: Array<[string, string, unknown?]> = [
    ['GET', channelsPath(productId)],
    [
      'POST',
      channelsPath(productId),
      { kind: 'webhook', name: 'Stolen', config: { url: receiverUrl, secret } },
    ],
    ['PATCH', channelsPath(productId, channel.id), { name: 'Taken' }],
    ['DELETE', channelsPath(productId, channel.id)],
    [
      'POST',
      `${channelsPath(productId, channel.id)}/test`,
      { message: { text: 'x' } },
    ],
    ['PATCH', channelsPath(bProduct, channel.id), { name: 'Taken' }],
    ['DELETE', channelsPath(bProduct, channel.id)],
    [
      'POST',
      `${channelsPath(bProduct, channel.id)}/test`,
      { message: { text: 'x' } },
    ],
  ]
  for (const [method, path, body] of calls) {
    const response = await call(method, path, { session: b.session, body })
    expect(response.status, `${method} ${path}`).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_found' },
    })
  }

  // Nothing B tried changed A's channel.
  expect(await listChannels(a.session, productId)).toEqual([
    expect.objectContaining({ id: channel.id, name: 'Orders hook' }),
  ])
})
