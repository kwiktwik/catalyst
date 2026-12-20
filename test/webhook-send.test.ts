import { afterEach, expect, it, vi } from 'vitest'
import { call, createProduct, signup } from './api'
import { channelsPath, connectWebhookOk, secret } from './channels'
import { type Reply, startReceiver } from './receiver'

afterEach(() => {
  vi.unstubAllGlobals()
})

type SendResultJson =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; retryable: boolean; reason: string; channelBroken?: boolean }

async function sendTest(
  session: string,
  productId: string,
  channelId: string,
  text = 'Hello from the test',
) {
  const response = await call(
    'POST',
    `${channelsPath(productId, channelId)}/test`,
    { session, body: { message: { text } } },
  )
  expect(response.status).toBe(200)
  return (await response.json()) as { result: SendResultJson }
}

/** HMAC-SHA256 as docs/CHANNELS.md describes it, computed here with WebCrypto and no product code. */
async function expectedSignature(
  key: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const encoder = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    encoder.encode(`${timestamp}.${body}`),
  )
  const hex = Array.from(new Uint8Array(mac), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  return `sha256=${hex}`
}

it('T4: a test send delivers one signed POST that verifies as docs/CHANNELS.md says', async () => {
  const receiver = startReceiver(200)
  const { session } = await signup()
  const productId = await createProduct(session)
  const channel = await connectWebhookOk(session, productId)
  receiver.received.length = 0 // forget the connect ping

  const before = Math.floor(Date.now() / 1000)
  const { result } = await sendTest(session, productId, channel.id)
  expect(result).toEqual({ ok: true, providerMessageId: null })

  expect(receiver.received).toHaveLength(1)
  const request = receiver.received[0]
  if (!request) throw new Error('nothing arrived')
  expect(request.method).toBe('POST')
  expect(request.headers.get('content-type')).toBe('application/json')

  const body = JSON.parse(request.body) as Record<string, unknown>
  expect(body).toMatchObject({
    delivery_id: expect.any(String),
    product_id: productId,
    rule: expect.any(Object),
    event: expect.objectContaining({ name: expect.any(String) }),
    user: expect.objectContaining({ id: expect.any(String) }),
    text: 'Hello from the test',
  })

  const idempotencyKey = request.headers.get('idempotency-key')
  expect(idempotencyKey).toBeTruthy()
  expect(idempotencyKey).toBe(body.delivery_id)

  const timestamp = request.headers.get('x-catalyst-timestamp') ?? ''
  expect(timestamp).toMatch(/^\d+$/)
  expect(Math.abs(Number(timestamp) - before)).toBeLessThan(60)
  expect(request.headers.get('x-catalyst-signature')).toBe(
    await expectedSignature(secret, timestamp, request.body),
  )
  // The wrong secret does not verify.
  expect(request.headers.get('x-catalyst-signature')).not.toBe(
    await expectedSignature(`${secret}x`, timestamp, request.body),
  )
})

type Case = {
  name: string
  reply: Reply
  ok: boolean
  retryable?: boolean
  /** The status code the reason must carry. */
  code?: number
}

const cases: Case[] = [
  { name: '200', reply: 200, ok: true },
  { name: '204', reply: 204, ok: true },
  { name: '408', reply: 408, ok: false, retryable: true, code: 408 },
  { name: '429', reply: 429, ok: false, retryable: true, code: 429 },
  { name: '500', reply: 500, ok: false, retryable: true, code: 500 },
  { name: '503', reply: 503, ok: false, retryable: true, code: 503 },
  { name: 'a timeout', reply: 'hang', ok: false, retryable: true },
  { name: 'a network error', reply: 'network', ok: false, retryable: true },
  { name: '400', reply: 400, ok: false, retryable: false, code: 400 },
  { name: '404', reply: 404, ok: false, retryable: false, code: 404 },
  { name: '301', reply: 301, ok: false, retryable: false, code: 301 },
]

it.each(cases)(
  'T5: an answer of $name maps to ok $ok, retryable $retryable',
  { timeout: 20_000 },
  async ({ reply, ok, retryable, code }) => {
    const receiver = startReceiver(200)
    const { session } = await signup()
    const productId = await createProduct(session)
    const channel = await connectWebhookOk(session, productId)
    receiver.received.length = 0
    receiver.reply(reply)

    const { result } = await sendTest(session, productId, channel.id)
    // One attempt: the adapter does not retry by itself, and does not follow a redirect.
    expect(receiver.received).toHaveLength(1)
    expect(receiver.received[0]?.redirect).toBe('manual')

    expect(result.ok).toBe(ok)
    if (result.ok) return
    expect(result.retryable).toBe(retryable)
    expect(result.reason.length).toBeGreaterThan(0)
    if (code !== undefined) expect(result.reason).toContain(String(code))
    if (reply === 'hang') expect(result.reason).toMatch(/did not answer/i)
    if (reply === 'network')
      expect(result.reason).toMatch(/could not be reached/i)
  },
)
