import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { call } from './api'
import { consume, eventRows, newIngest, track } from './ingest'

/** A D1 whose writes fail the way D1 fails: the batch rejects. */
function failingDb(): D1Database {
  return {
    prepare: (query: string) => env.DB.prepare(query),
    batch: async () => {
      throw new Error('D1_ERROR: Network connection lost.')
    },
    exec: async () => {
      throw new Error('D1_ERROR: Network connection lost.')
    },
  } as unknown as D1Database
}

it('R10: when D1 throws inside the consumer, the message is retried and not acked; nothing is stored', async () => {
  const ingest = await newIngest()
  expect(
    (await track(ingest, { event: 'signed_up', user_id: 'u_1' })).status,
  ).toBe(202)
  const bodies = ingest.queue.take()

  const { ids, result } = await consume(bodies, { ...env, DB: failingDb() })
  expect(result.retryMessages.map((m) => m.msgId)).toEqual(ids)
  expect(result.explicitAcks).toEqual([])
  expect(result.ackAll).toBe(false)
  expect(await eventRows(ingest.productId)).toEqual([])

  // The redelivery, once D1 is back, stores the event.
  const again = await consume(bodies)
  expect(again.result.explicitAcks).toEqual(again.ids)
  expect(await eventRows(ingest.productId)).toHaveLength(1)
})

it('R10: when the queue refuses, /v1/track answers 503, stores nothing, and the same event_id goes through on retry', async () => {
  const ingest = await newIngest()
  const refusing = {
    send: async () => {
      throw new Error('Queue send failed: internal error')
    },
  } as unknown as Queue
  const body = { event: 'order_paid', user_id: 'u_1', event_id: 'order_paid:9' }

  const response = await call('POST', '/v1/track', {
    env: { ...ingest.env, EVENTS: refusing },
    headers: { authorization: `Bearer ${ingest.key}` },
    body,
  })
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({
    error: { code: 'queue_unavailable' },
  })
  expect(await eventRows(ingest.productId)).toEqual([])
  expect(ingest.queue.sent).toEqual([])

  const retry = await track(ingest, body)
  expect(retry.status).toBe(202)
  expect(await retry.json()).toEqual({ ok: true, event_id: 'order_paid:9' })
})
