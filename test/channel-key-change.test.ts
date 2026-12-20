import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call, createProduct, signup } from './api'
import { channelsPath, connectWebhookOk, secret } from './channels'
import { receiverUrl, startReceiver } from './receiver'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Another valid key: 32 bytes, base64. */
const otherKey = btoa('1'.repeat(32))

it('T10: with a changed ENCRYPTION_KEY the list still answers 200 and a test send fails with a clear reason, no secret', async () => {
  const receiver = startReceiver(200)
  const { session } = await signup()
  const productId = await createProduct(session)
  const channel = await connectWebhookOk(session, productId)
  receiver.received.length = 0
  expect(otherKey).not.toBe(env.ENCRYPTION_KEY)
  const changed = { ...env, ENCRYPTION_KEY: otherKey }

  const list = await call('GET', channelsPath(productId), {
    session,
    env: changed,
  })
  expect(list.status).toBe(200)
  const listText = await list.text()
  expect(listText).not.toContain(secret)
  expect(JSON.parse(listText)).toMatchObject({
    channels: [
      {
        id: channel.id,
        kind: 'webhook',
        name: 'Orders hook',
        status: 'ok',
        config: { url: receiverUrl },
      },
    ],
  })

  const test = await call(
    'POST',
    `${channelsPath(productId, channel.id)}/test`,
    { session, env: changed, body: { message: { text: 'hi' } } },
  )
  const testText = await test.text()
  expect(testText).not.toContain(secret)
  // Nothing was sent with a config that could not be read.
  expect(receiver.received).toHaveLength(0)
  // A clear reason: it names the stored credentials and says to reconnect,
  // not "try again", which cannot help.
  expect(test.status, testText).not.toBe(500)
  expect(testText).toMatch(/credential|config|ENCRYPTION_KEY/i)
  expect(testText).toMatch(/reconnect/i)
})
