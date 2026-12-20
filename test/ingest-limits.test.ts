import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { createKeyOk } from './api'
import { newIngest, track } from './ingest'

/**
 * `INGEST_LIMITER` windows are aligned to the wall clock minute. Start well
 * inside one, so the window cannot roll over while the test counts.
 */
async function awayFromWindowEdge(): Promise<void> {
  const intoMinute = Date.now() % 60_000
  if (intoMinute > 50_000) {
    await new Promise((resolve) =>
      setTimeout(resolve, 60_000 - intoMinute + 200),
    )
  }
}

it('R9: with the limit of 1000 a minute reached for a key, the next call is 429 rate_limited and a second key is still accepted', async () => {
  const ingest = await newIngest()
  const second = await createKeyOk(ingest.session, ingest.productId, 'Second')
  const body = { event: 'signed_up', user_id: 'u_1' }

  await awayFromWindowEdge()
  // Call 1 of the minute: it also warms the key cache.
  expect((await track(ingest, body)).status).toBe(202)
  const { results } = await env.DB.prepare(
    'SELECT id FROM write_keys WHERE product_id = ? AND name = ?',
  )
    .bind(ingest.productId, 'Server')
    .all<{ id: string }>()
  const keyId = results[0]?.id
  if (!keyId) throw new Error('no key row')

  // Calls 2 to 999, counted on the same limiter through the binding itself.
  for (let i = 0; i < 998; i++) {
    const { success } = await env.INGEST_LIMITER.limit({ key: keyId })
    expect(success).toBe(true)
  }

  // Call 1000 of the minute is still accepted.
  expect((await track(ingest, body)).status).toBe(202)

  const limited = await track(ingest, body)
  expect(limited.status).toBe(429)
  expect(await limited.json()).toMatchObject({
    error: { code: 'rate_limited' },
  })
  // Calls 1 and 1000 were queued; the limited call put nothing on the queue.
  expect(ingest.queue.sent).toHaveLength(2)

  const other = await track({ key: second.secret, env: ingest.env }, body)
  expect(other.status).toBe(202)
}, 90_000)
