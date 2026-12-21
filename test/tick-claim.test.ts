import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { tick } from '../src/worker/pipeline/tick'
import { RecordingQueue } from './ingest'
import {
  consumeSends,
  createRuleOk,
  drainEvents,
  newEventId,
  newWebhookSetup,
  type Setup,
} from './rules'
import {
  clearDeliveries,
  hour,
  onlyDelivery,
  receivedAt,
  tickAt,
  trackOk,
} from './waits'

/** KWIK-1728 T7 (R7): what one tick claims, two ticks at once, and a delivery published three times. */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

const base = Date.UTC(2026, 11, 20, 0, 0, 0)

/**
 * `count` `scheduled` rows of one rule, all due before `base + count` seconds,
 * written straight into D1 in a shuffled order so that insert order is not
 * due order. Returns the ids from the oldest `due_at` to the newest.
 */
async function seedDue(setup: Setup, count: number): Promise<string[]> {
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    message: { text: 'Back' },
  })
  const order = Array.from({ length: count }, (_, i) => i)
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[order[i], order[j]] = [order[j] as number, order[i] as number]
  }
  const id = (rank: number) => `dlv_t7_${String(rank).padStart(5, '0')}`
  const lit = (v: string) => `'${v}'`
  for (let start = 0; start < order.length; start += 100) {
    const values = order.slice(start, start + 100).map((rank) => {
      const due = base + rank * 1000
      return `(${[
        lit(id(rank)),
        lit(setup.productId),
        lit(rule.id),
        lit(`evt_t7_${rank}`),
        lit(`u_${rank}`),
        lit(setup.channelId),
        "'scheduled'",
        due,
        0,
        due - hour,
        due - hour,
      ].join(', ')})`
    })
    await env.DB.prepare(
      `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, created_at, updated_at) VALUES ${values.join(', ')}`,
    ).run()
  }
  return Array.from({ length: count }, (_, rank) => id(rank))
}

async function statusCounts(productId: string) {
  const { results } = await env.DB.prepare(
    'SELECT status, count(*) AS n FROM deliveries WHERE product_id = ? GROUP BY status ORDER BY status',
  )
    .bind(productId)
    .all<{ status: string; n: number }>()
  return Object.fromEntries(results.map((r) => [r.status, r.n]))
}

it('T7: with 1500 due rows one tick publishes the 1000 oldest, in pages of the oldest first, and the next tick the other 500', async () => {
  const setup = await newWebhookSetup()
  const oldestFirst = await seedDue(setup, 1500)
  const now = base + 2 * hour

  const first = await tickAt(setup, now)
  expect(first.result.published).toBe(1000)
  expect(first.ids).toHaveLength(1000)
  expect(new Set(first.ids)).toEqual(new Set(oldestFirst.slice(0, 1000)))
  // Each page of 100 holds the oldest rows still due.
  for (let page = 0; page < 10; page++) {
    expect(new Set(first.ids.slice(page * 100, page * 100 + 100))).toEqual(
      new Set(oldestFirst.slice(page * 100, page * 100 + 100)),
    )
  }
  expect(await statusCounts(setup.productId)).toEqual({
    queued: 1000,
    scheduled: 500,
  })

  const second = await tickAt(setup, now + 60_000)
  expect(new Set(second.ids)).toEqual(new Set(oldestFirst.slice(1000)))
  expect(await statusCounts(setup.productId)).toEqual({ queued: 1500 })
})

it('T7: two ticks started together publish 1500 distinct ids in total and none twice', async () => {
  const setup = await newWebhookSetup()
  const all = await seedDue(setup, 1500)
  const now = base + 2 * hour

  const queues = [new RecordingQueue(), new RecordingQueue()]
  const results = await Promise.all(
    queues.map((queue) =>
      tick({ ...setup.env, SENDS: queue as unknown as Queue }, now),
    ),
  )
  const published = queues.map((queue) =>
    (queue.take() as Array<{ id: string }>).map((m) => m.id),
  )
  const together = published.flat()

  expect(results.map((r) => r.published)).toEqual(
    published.map((p) => p.length),
  )
  for (const ids of published) expect(ids.length).toBeLessThanOrEqual(1000)
  expect(together).toHaveLength(1500)
  expect(new Set(together).size).toBe(1500)
  expect(new Set(together)).toEqual(new Set(all))
  expect(await statusCounts(setup.productId)).toEqual({ queued: 1500 })
})

it('T7: a delivery id put on the sends queue three times produces one request', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    message: { text: 'Back' },
  })
  const eventId = await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: newEventId(),
  })
  expect(await drainEvents(setup)).toEqual([])
  const due = (await receivedAt(setup.productId, eventId)) + hour

  const { ids } = await tickAt(setup, due)
  expect(ids).toHaveLength(1)
  const message = { type: 'delivery', id: ids[0] }

  // The same message three times, as the sends queue may deliver it: one batch through the Worker's consumer.
  const { explicitAcks, retryMessages } = await consumeSends(
    [message, message, message],
    setup.env,
  )
  expect(retryMessages).toEqual([])
  expect(explicitAcks).toHaveLength(3)

  expect(setup.receiver.received).toHaveLength(1)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 1,
  })
})
