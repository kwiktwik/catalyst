import { expect, it } from 'vitest'
import { consume, drain, eventRows, newIngest, track } from './ingest'

it('R3: the same event_id posted twice is one row; the second call still answers 202', async () => {
  const ingest = await newIngest()
  const body = {
    event: 'order_paid',
    user_id: 'u_1',
    event_id: 'order_paid:o_1',
  }
  const first = await track(ingest, body)
  const second = await track(ingest, body)
  expect(first.status).toBe(202)
  expect(second.status).toBe(202)
  expect(await first.json()).toEqual({ ok: true, event_id: 'order_paid:o_1' })
  expect(await second.json()).toEqual({ ok: true, event_id: 'order_paid:o_1' })

  const { ids, result } = await drain(ingest)
  expect(ids).toHaveLength(2)
  expect([...result.explicitAcks].sort()).toEqual([...ids].sort())
  const rows = await eventRows(ingest.productId)
  expect(rows.map((r) => r.event_id)).toEqual(['order_paid:o_1'])
})

it('R3: the consumer handed the same batch twice stores one row', async () => {
  const ingest = await newIngest()
  expect(
    (await track(ingest, { event: 'signed_up', user_id: 'u_1' })).status,
  ).toBe(202)
  const bodies = ingest.queue.take()
  expect(bodies).toHaveLength(1)

  const once = await consume(bodies)
  const twice = await consume(bodies)
  expect(once.result.explicitAcks).toEqual(once.ids)
  expect(twice.result.explicitAcks).toEqual(twice.ids)
  expect(await eventRows(ingest.productId)).toHaveLength(1)
})

it('R3: the same event_id in two products is two events', async () => {
  const a = await newIngest()
  const b = await newIngest()
  const body = { event: 'order_paid', user_id: 'u_1', event_id: 'shared:1' }
  expect((await track(a, body)).status).toBe(202)
  expect((await track(b, body)).status).toBe(202)
  await drain(a)
  await drain(b)

  const rowsA = await eventRows(a.productId)
  const rowsB = await eventRows(b.productId)
  expect(rowsA.map((r) => [r.product_id, r.event_id])).toEqual([
    [a.productId, 'shared:1'],
  ])
  expect(rowsB.map((r) => [r.product_id, r.event_id])).toEqual([
    [b.productId, 'shared:1'],
  ])
})

it('R3: a call with no event_id gets a new one each time, so two calls are two rows', async () => {
  const ingest = await newIngest()
  const first = (await (
    await track(ingest, { event: 'signed_up', user_id: 'u_1' })
  ).json()) as { event_id: string }
  const second = (await (
    await track(ingest, { event: 'signed_up', user_id: 'u_1' })
  ).json()) as { event_id: string }
  expect(first.event_id).not.toBe(second.event_id)
  await drain(ingest)
  expect(await eventRows(ingest.productId)).toHaveLength(2)
})
