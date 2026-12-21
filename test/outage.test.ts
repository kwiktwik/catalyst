import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  createRuleOk,
  deliveryRows,
  drainEvents,
  newEventId,
  newWebhookSetup,
  sentBody,
} from './rules'
import { clearDeliveries, day, dispatchAt, tickAt, trackOk } from './waits'

/**
 * KWIK-1728 T11: a long outage does not blast. 200 deliveries became due one
 * after another over a day in which no tick ran; when ticks resume each is
 * sent once, the oldest first.
 */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

// 200 tracks and 200 sends. A quiet runner finishes in about 2s. A busy one
// exceeds the default 5s limit.
it('T11: 200 deliveries that became due while ticks were stopped for a day are each sent once after ticks resume, oldest first', {
  timeout: 30_000,
}, async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    message: { text: 'Back, {{ user.id }}' },
  })
  for (let i = 0; i < 200; i += 20) {
    await Promise.all(
      Array.from({ length: 20 }, (_, k) =>
        trackOk(setup, {
          event: 'cart_abandoned',
          user_id: `u_${i + k}`,
          event_id: newEventId(),
        }),
      ),
    )
  }
  expect(await drainEvents(setup)).toEqual([])
  const rows = await deliveryRows(setup.productId)
  expect(rows).toHaveLength(200)
  expect(rows.every((r) => r.status === 'scheduled')).toBe(true)

  // The day without ticks: the rows fell due one after another across it,
  // in an order unrelated to how they were written.
  const stopped = Date.UTC(2026, 11, 20, 0, 0, 0)
  const shuffled = rows.map((r) => r.id).sort(() => Math.random() - 0.5)
  const step = day / 200
  await env.DB.batch(
    shuffled.map((id, rank) =>
      env.DB.prepare('UPDATE deliveries SET due_at = ?2 WHERE id = ?1').bind(
        id,
        stopped + Math.floor(rank * step),
      ),
    ),
  )
  const oldestFirst = shuffled

  // Ticks resume a day later.
  const resumed = stopped + day
  const { result, ids } = await tickAt(setup, resumed)
  expect(result.published).toBe(200)
  expect(ids).toHaveLength(200)
  expect(new Set(ids).size).toBe(200)
  // Oldest first: each page of 100 holds the oldest rows still due.
  expect(new Set(ids.slice(0, 100))).toEqual(new Set(oldestFirst.slice(0, 100)))
  expect(new Set(ids.slice(100))).toEqual(new Set(oldestFirst.slice(100)))

  await dispatchAt(setup, ids, resumed)
  expect(setup.receiver.received).toHaveLength(200)
  const sentIds = setup.receiver.received.map(
    (_, i) => sentBody(setup.receiver, i).delivery_id,
  )
  expect(new Set(sentIds).size).toBe(200)
  expect(sentIds).toEqual(ids)
  const after = await deliveryRows(setup.productId)
  expect(after.every((r) => r.status === 'sent' && r.attempts === 1)).toBe(true)

  // The next ticks find nothing: no second send of any of them.
  for (const later of [resumed + 60_000, resumed + day]) {
    expect((await tickAt(setup, later)).ids).toEqual([])
  }
  expect(setup.receiver.received).toHaveLength(200)
})
