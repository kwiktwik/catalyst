import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { limits } from '../src/worker/limits'
import { call } from './api'
import { consume, track } from './ingest'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  drainEvents,
  expectedDeliveryId,
  newEventId,
  newWebhookSetup,
  patchRule,
  type Setup,
} from './rules'

/** KWIK-2169: what an event did, in `events.outcomes` and in the events API. */

afterEach(() => {
  vi.unstubAllGlobals()
})

type Item = {
  result: string
  rule_id?: string
  rule_name?: string
  delivery?: { id: string; status: string } | null
  count?: number
  path?: string
  op?: string
  found?: string
  needed?: string
}

async function outcomesOf(setup: Setup, eventId: string) {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/events?event_id=${eventId}`,
    { session: setup.session },
  )
  const { events } = (await response.json()) as {
    events: { outcomes: Item[] | null }[]
  }
  expect(events).toHaveLength(1)
  return events[0]?.outcomes ?? null
}

async function stored(setup: Setup, eventId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT outcomes FROM events WHERE product_id = ? AND event_id = ?',
  )
    .bind(setup.productId, eventId)
    .first<{ outcomes: string | null }>()
  return row?.outcomes ?? null
}

function rule(
  setup: Setup,
  name: string,
  conditions: unknown[] = [],
  enabled = true,
) {
  return createRuleOk(setup, {
    name,
    event_name: 'order_paid',
    conditions,
    channel_id: setup.channelId,
    message: { text: name },
    enabled,
  })
}

const bigTotal = { path: 'properties.total', op: 'gte', value: 1000 }

async function send(setup: Setup, eventId: string, extra: object = {}) {
  await track(setup, {
    event: 'order_paid',
    user_id: 'u_1',
    event_id: eventId,
    properties: { total: 200 },
    ...extra,
  })
}

it('3.1: records matched and the first failed condition of every enabled rule on the event, matched first', async () => {
  const setup = await newWebhookSetup()
  const big = await rule(setup, 'Big spender', [
    { path: 'properties.total', op: 'exists' },
    bigTotal,
    { path: 'traits.plan', op: 'eq', value: 'pro' },
  ])
  const pro = await rule(setup, 'Pro', [
    { path: 'traits.plan', op: 'eq', value: 'pro' },
  ])
  const thanks = await rule(setup, 'Thanks')
  await rule(setup, 'Off', [], false)
  const eventId = newEventId()
  await send(setup, eventId)
  await drainAll(setup)

  expect(await outcomesOf(setup, eventId)).toEqual([
    {
      result: 'matched',
      rule_id: thanks.id,
      rule_name: 'Thanks',
      delivery: {
        id: await expectedDeliveryId(thanks.id, eventId),
        status: 'sent',
      },
    },
    {
      result: 'condition_failed',
      rule_id: big.id,
      rule_name: 'Big spender',
      path: 'properties.total',
      op: 'gte',
      found: '200',
      needed: '1000',
      delivery: null,
    },
    {
      result: 'condition_failed',
      rule_id: pro.id,
      rule_name: 'Pro',
      path: 'traits.plan',
      op: 'eq',
      needed: '"pro"',
      delivery: null,
    },
  ])
})

it('3.1: an event with no listener stores an empty list; one over 24 hours old stores too_old', async () => {
  const setup = await newWebhookSetup()
  const lonely = newEventId()
  await send(setup, lonely)
  await drainAll(setup)
  expect(await stored(setup, lonely)).toBe('[]')

  await rule(setup, 'Thanks')
  const old = newEventId()
  await send(setup, old, {
    occurred_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
  })
  await drainAll(setup)
  expect(await outcomesOf(setup, old)).toEqual([{ result: 'too_old' }])
  expect(await deliveryRows(setup.productId)).toEqual([])
})

it('3.2: no listener, then a new rule, then the same event_id again sends one message and records it', async () => {
  const setup = await newWebhookSetup()
  const eventId = newEventId()
  await send(setup, eventId)
  await drainAll(setup)
  expect(await outcomesOf(setup, eventId)).toEqual([])

  const thanks = await rule(setup, 'Thanks')
  for (let replay = 0; replay < 2; replay++) {
    await send(setup, eventId)
    await drainAll(setup)
  }
  expect(setup.receiver.received).toHaveLength(1)
  expect(await outcomesOf(setup, eventId)).toMatchObject([
    {
      result: 'matched',
      rule_id: thanks.id,
      rule_name: 'Thanks',
      delivery: { status: 'sent' },
    },
  ])
})

it('3.2: a replay turns a failed condition to matched, and never a match back', async () => {
  const setup = await newWebhookSetup()
  const big = await rule(setup, 'Big spender', [bigTotal])
  const thanks = await rule(setup, 'Thanks')
  const eventId = newEventId()
  await send(setup, eventId)
  await drainAll(setup)

  // Big spender now takes 200; Thanks no longer does.
  await patchRule(setup, big.id, { conditions: [] })
  await patchRule(setup, thanks.id, { conditions: [bigTotal] })
  await send(setup, eventId)
  await drainAll(setup)
  const both = await outcomesOf(setup, eventId)
  expect(both?.map((item) => [item.rule_name, item.result]).sort()).toEqual([
    ['Big spender', 'matched'],
    ['Thanks', 'matched'],
  ])

  // Rules that are off, and a replay that comes too late, change nothing.
  await patchRule(setup, big.id, { enabled: false })
  await patchRule(setup, thanks.id, { enabled: false })
  await send(setup, eventId)
  await drainAll(setup)
  await send(setup, eventId, { occurred_at: '2026-01-01T00:00:00Z' })
  await drainAll(setup)
  expect(await outcomesOf(setup, eventId)).toEqual(both)
  expect(setup.receiver.received).toHaveLength(2)
})

it('3.2: an event from before outcomes says so, and a replay does not deny the message it made', async () => {
  const setup = await newWebhookSetup()
  const thanks = await rule(setup, 'Thanks')
  const eventId = newEventId()
  await send(setup, eventId)
  await drainAll(setup)
  await env.DB.prepare('UPDATE events SET outcomes = NULL WHERE event_id = ?')
    .bind(eventId)
    .run()
  expect(await outcomesOf(setup, eventId)).toBeNull()

  await patchRule(setup, thanks.id, { conditions: [bigTotal] })
  await send(setup, eventId)
  await drainAll(setup)
  expect(await outcomesOf(setup, eventId)).toMatchObject([
    { result: 'matched', rule_id: thanks.id },
  ])
})

it('3.2: two runs of one event at once keep both results', async () => {
  const setup = await newWebhookSetup()
  const thanks = await rule(setup, 'Thanks')
  const eventId = newEventId()
  await send(setup, eventId)
  const [body] = setup.queue.take()

  // Between this run's read and its write, the other run writes what it saw.
  const other = { result: 'matched', rule_id: 'rule_other' }
  let raced = false
  const DB = new Proxy(env.DB, {
    get(db, key) {
      if (key === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (!raced && (await stored(setup, eventId)) === null) {
            const known = await db
              .prepare('SELECT 1 FROM events WHERE event_id = ?')
              .bind(eventId)
              .first()
            if (known) {
              raced = true
              await db
                .prepare('UPDATE events SET outcomes = ? WHERE event_id = ?')
                .bind(JSON.stringify([other]), eventId)
                .run()
            }
          }
          return db.batch(statements)
        }
      }
      const value = Reflect.get(db, key)
      return typeof value === 'function' ? value.bind(db) : value
    },
  })
  const { result } = await consume([body], { ...setup.env, DB })
  expect(result.retryMessages).toEqual([])
  expect(raced).toBe(true)
  expect(JSON.parse((await stored(setup, eventId)) ?? '')).toEqual([
    other,
    { result: 'matched', rule_id: thanks.id },
  ])
  expect(await deliveryRows(setup.productId)).toHaveLength(1)
})

it('3.3: 100 rules on one event stay within 4 KB, matched first, and count what is left out', async () => {
  const setup = await newWebhookSetup()
  const first = await rule(setup, 'First', [bigTotal])
  // Copies of one rule, straight into D1: 98 that fail on a long value, and one that matches, last.
  const long = JSON.stringify([
    { path: 'properties.note', op: 'eq', value: '😀"'.repeat(1000) },
  ])
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
     INSERT INTO rules (id, product_id, name, event_name, conditions, wait_seconds, unless_event, channel_id, message, enabled, created_at, updated_at)
     SELECT 'rule_copy_' || printf('%030d', i), product_id, 'Copy ' || i, event_name, CASE i WHEN 99 THEN '[]' ELSE ?2 END, 0, NULL, channel_id, message, 1, created_at, updated_at
     FROM rules, n WHERE id = ?1`,
  )
    .bind(first.id, long)
    .run()
  const eventId = newEventId()
  const properties = { total: 200, note: 'é'.repeat(5000) }
  await send(setup, eventId, { properties })
  await drainEvents(setup)

  const raw = (await stored(setup, eventId)) ?? ''
  expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(4096)
  const items = JSON.parse(raw) as Item[]
  expect(items[0]).toEqual({
    result: 'matched',
    rule_id: `rule_copy_${'99'.padStart(30, '0')}`,
  })
  const more = items.at(-1)
  expect(more?.result).toBe('more')
  expect(items.length - 1 + (more?.count ?? 0)).toBe(100)
  for (const item of items) {
    expect((item.found ?? '').length).toBeLessThanOrEqual(
      limits.outcomeValueChars + 2,
    )
  }
  expect(await deliveryRows(setup.productId)).toHaveLength(1)

  // The same message again: nothing moves.
  await send(setup, eventId, { properties })
  await drainEvents(setup)
  expect(await stored(setup, eventId)).toBe(raw)
})
