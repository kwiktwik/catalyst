import { env } from 'cloudflare:test'
import { beforeEach, expect, it } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { createProduct, login } from './api'
import { idsLeft, insertRow, seedDelivery, seedEvent } from './retention'
import { day, setDelivery } from './waits'

/**
 * KWIK-1734 T1 (R1), T2 (R2) and T3 (R3): what the nightly prune removes and
 * what it leaves. `wrangler.jsonc` sets 90 days for events and 180 for
 * deliveries. Time is only the `now` given to `prune`.
 */

const now = Date.UTC(2026, 11, 22, 3, 0, 0)

// Storage is shared by the tests of one file, and a prune reads every product.
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM deliveries'),
    env.DB.prepare('DELETE FROM events'),
    env.DB.prepare('DELETE FROM sessions'),
  ])
})

async function newProduct(): Promise<string> {
  const { session } = await login()
  return createProduct(session)
}

it('T1: only the newer of each pair and the live session remain', async () => {
  const productId = await newProduct()
  // Only `received_at` counts: this one happened long before it was received.
  await seedEvent(productId, 'evt_89', now - 89 * day, now - 200 * day)
  await seedEvent(productId, 'evt_91', now - 91 * day)
  for (const status of ['sent', 'skipped', 'failed']) {
    // Only `updated_at` counts: both were created on the same day.
    const createdAt = now - 200 * day
    await seedDelivery(productId, `${status}_179`, status, now - 179 * day, {
      createdAt,
    })
    await seedDelivery(productId, `${status}_181`, status, now - 181 * day, {
      createdAt,
    })
  }
  const account = await env.DB.prepare(
    'SELECT account_id FROM products WHERE id = ?1',
  )
    .bind(productId)
    .first<{ account_id: string }>()
  await env.DB.prepare('DELETE FROM sessions').run()
  for (const [id, expiresAt] of [
    ['expired', now - 1000],
    ['live', now + 1000],
  ] as const) {
    await insertRow('sessions', {
      id,
      account_id: account?.account_id ?? '',
      expires_at: expiresAt,
      created_at: now - 30 * day,
    })
  }

  const removed = await prune(env, now)

  expect(await idsLeft('events', productId)).toEqual(['evt_89'])
  expect(await idsLeft('deliveries', productId)).toEqual([
    'failed_179',
    'sent_179',
    'skipped_179',
  ])
  const sessions = await env.DB.prepare('SELECT id FROM sessions').all()
  expect(sessions.results).toEqual([{ id: 'live' }])
  expect(removed).toMatchObject({ events: 1, deliveries: 3, sessions: 1 })
})

it.each(['scheduled', 'queued', 'sending'])(
  'T2: a 95-day-old event with a %s delivery survives, and goes once the delivery is sent and old enough',
  async (status) => {
    const productId = await newProduct()
    await seedEvent(productId, 'evt_waiting', now - 95 * day)
    await seedEvent(productId, 'evt_alone', now - 95 * day)
    await seedDelivery(productId, 'dlv_waiting', status, now - 95 * day, {
      eventId: 'evt_waiting',
    })

    await prune(env, now)
    expect(await idsLeft('events', productId)).toEqual(['evt_waiting'])
    expect(await idsLeft('deliveries', productId)).toEqual(['dlv_waiting'])

    // Never sent, it stays whatever its age.
    await prune(env, now + 200 * day)
    expect(await idsLeft('events', productId)).toEqual(['evt_waiting'])
    expect(await idsLeft('deliveries', productId)).toEqual(['dlv_waiting'])

    const sentAt = now + 200 * day
    await setDelivery('dlv_waiting', {
      status: 'sent',
      sent_at: sentAt,
      updated_at: sentAt,
    })
    await prune(env, sentAt + 179 * day)
    expect(await idsLeft('deliveries', productId)).toEqual(['dlv_waiting'])
    await prune(env, sentAt + 181 * day)
    expect(await idsLeft('events', productId)).toEqual([])
    expect(await idsLeft('deliveries', productId)).toEqual([])
  },
)

it('T2: a retention of "7" days behaves as 31: 20 days old survives, 40 days old does not', async () => {
  const productId = await newProduct()
  await seedEvent(productId, 'evt_20', now - 20 * day)
  await seedEvent(productId, 'evt_40', now - 40 * day)
  await seedDelivery(productId, 'dlv_20', 'sent', now - 20 * day)
  await seedDelivery(productId, 'dlv_40', 'sent', now - 40 * day)

  await prune(
    { ...env, EVENT_RETENTION_DAYS: '7', DELIVERY_RETENTION_DAYS: '7' },
    now,
  )

  expect(await idsLeft('events', productId)).toEqual(['evt_20'])
  expect(await idsLeft('deliveries', productId)).toEqual(['dlv_20'])
})

/** `env`, with the row count of every `DELETE FROM events` this run made. */
function recordingEnv() {
  const batches: number[] = []
  const prepare = (sql: string) => {
    const statement = env.DB.prepare(sql)
    if (!sql.startsWith('DELETE FROM events')) return statement
    return {
      bind: (...values: unknown[]) => ({
        run: async () => {
          const result = await statement.bind(...values).run()
          batches.push(result.meta.changes)
          return result
        },
      }),
    }
  }
  return {
    batches,
    env: { ...env, DB: { prepare } as unknown as D1Database },
  }
}

it('T3: 250,000 old events leave in three runs at the real limits: 150,000, 50,000, then 0', async () => {
  const productId = await newProduct()
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250000)
     INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     SELECT ?1, 'evt_' || i, 'signed_up', 'u_1', ?2, ?2, '{}' FROM n`,
  )
    .bind(productId, now - 100 * day)
    .run()
  await seedEvent(productId, 'evt_new', now - day)

  const left = async () =>
    (await env.DB.prepare(
      "SELECT count(*) AS n FROM events WHERE product_id = ?1 AND event_id != 'evt_new'",
    )
      .bind(productId)
      .first<number>('n')) ?? -1
  expect(await left()).toBe(250_000)

  for (const [night, expected] of [150_000, 50_000, 0].entries()) {
    const before = await left()
    const run = recordingEnv()
    const removed = await prune(run.env, now + night * 1000)
    expect(await left()).toBe(expected)
    expect(removed.events).toBe(before - expected)
    // R3: batches of 1000 rows.
    expect(Math.max(...run.batches)).toBe(1000)
  }
  expect(await idsLeft('events', productId)).toEqual(['evt_new'])
}, 120_000)
