import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { oldestOverdueSeconds } from '../src/worker/pipeline/tick'
import { call } from './api'
import { createRuleOk, newWebhookSetup, type Setup } from './rules'
import { clearDeliveries, hour, minute, tickAt } from './waits'

/** KWIK-1728 T8 (R8): `/health` shows the age of the oldest overdue delivery. */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

async function health() {
  const response = await call('GET', '/health')
  expect(response.status).toBe(200)
  return (await response.json()) as { oldest_overdue_seconds: number }
}

/** One `scheduled` row due at `dueAt`, written straight into D1. */
async function scheduledAt(setup: Setup, id: string, dueAt: number) {
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    message: { text: 'Back' },
  })
  await env.DB.prepare(
    `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'u_1', ?5, 'scheduled', ?6, 0, ?7, ?7)`,
  )
    .bind(
      id,
      setup.productId,
      rule.id,
      `evt_${id}`,
      setup.channelId,
      dueAt,
      dueAt - hour,
    )
    .run()
}

it('T8: /health shows oldest_overdue_seconds 0 with nothing due', async () => {
  expect((await health()).oldest_overdue_seconds).toBe(0)

  // A row that is waiting but not yet due is not overdue.
  const setup = await newWebhookSetup()
  await scheduledAt(setup, 'dlv_t8_future', Date.now() + 10 * minute)
  expect((await health()).oldest_overdue_seconds).toBe(0)
})

it('T8: /health shows about 300 with a row due five minutes before now', async () => {
  const setup = await newWebhookSetup()
  await scheduledAt(setup, 'dlv_t8_late', Date.now() - 5 * minute)
  await scheduledAt(setup, 'dlv_t8_future', Date.now() + 10 * minute)

  const seconds = (await health()).oldest_overdue_seconds
  expect(seconds).toBeGreaterThanOrEqual(300)
  expect(seconds).toBeLessThanOrEqual(302)
})

it('T8: the age grows while ticks are stopped and is 0 after a tick', async () => {
  const setup = await newWebhookSetup()
  const due = Date.UTC(2026, 11, 20, 12, 0, 0)
  await scheduledAt(setup, 'dlv_t8_a', due)
  await scheduledAt(setup, 'dlv_t8_b', due + minute)

  expect(await oldestOverdueSeconds(setup.env, due - 1)).toBe(0)
  expect(await oldestOverdueSeconds(setup.env, due + 5 * minute)).toBe(300)
  expect(await oldestOverdueSeconds(setup.env, due + 6 * minute)).toBe(360)

  expect((await tickAt(setup, due + 6 * minute)).ids).toHaveLength(2)
  expect(await oldestOverdueSeconds(setup.env, due + 6 * minute)).toBe(0)
})
