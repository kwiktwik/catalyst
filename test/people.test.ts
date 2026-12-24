import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { startGraph, config as whatsAppConfig } from './graph'
import { newIngest, track } from './ingest'
import { connectOk } from './provider'
import {
  createRuleOk,
  drainAll,
  newEventId,
  newSendIngest,
  newWebhookSetup,
  type SendIngest,
} from './rules'
import { emailsSent, identifyOk, newEmailSetup, v1 } from './unsubscribe'

/** KWIK-2169: finding people and messages, one person's timeline, and test sends to people who unsubscribed. */

afterEach(() => {
  vi.unstubAllGlobals()
})

async function get<T>(
  { session, productId }: { session: string; productId: string },
  path: string,
): Promise<T> {
  const response = await call('GET', `/api/products/${productId}${path}`, {
    session,
  })
  expect(response.status).toBe(200)
  return (await response.json()) as T
}

type People = {
  users: { user_id: string }[]
  next_before: string | null
}

async function find(
  ingest: { session: string; productId: string },
  search: string,
) {
  const { users } = await get<People>(
    ingest,
    `/users?search=${encodeURIComponent(search)}`,
  )
  return users.map((user) => user.user_id)
}

it('3.8: People lists users last updated first, 50 a page, and only this product', async () => {
  const ingest = await newIngest()
  const other = await newIngest()
  await identifyOk(other, 'u_other', { plan: 'pro' })
  // Two users share each time, so a page can end between them.
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101)
     INSERT INTO profiles (product_id, user_id, traits, created_at, updated_at)
     SELECT ?1, 'u_' || printf('%03d', i), '{}', 1, 1000 + i / 2 FROM n`,
  )
    .bind(ingest.productId)
    .run()

  const sizes: number[] = []
  const seen: string[] = []
  let before: string | null = null
  do {
    const page: People = await get<People>(
      ingest,
      `/users${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    )
    sizes.push(page.users.length)
    seen.push(...page.users.map((user) => user.user_id))
    before = page.next_before
  } while (before)
  expect(sizes).toEqual([50, 50, 1])
  expect(seen).toEqual(
    Array.from(
      { length: 101 },
      (_, i) => `u_${String(101 - i).padStart(3, '0')}`,
    ),
  )
  await identifyOk(ingest, 'u_007', { plan: 'pro' })
  const first = await get<People>(ingest, '/users')
  expect(first.users[0]?.user_id).toBe('u_007')
})

it('3.8 and 3.10: search finds the start of an id, or a whole email or phone', async () => {
  const ingest = await newIngest()
  await identifyOk(ingest, 'u_1', { email: 'Asha@example.com' })
  await identifyOk(ingest, 'u_12', { phone: '+91 98000-00012' })
  await identifyOk(ingest, 'U_1', {})
  await identifyOk(ingest, '100%_😀', {})

  expect((await find(ingest, 'u_1')).sort()).toEqual(['u_1', 'u_12'])
  expect(await find(ingest, '100%_')).toEqual(['100%_😀'])
  expect(await find(ingest, '%')).toEqual([])
  expect(await find(ingest, 'asha@example.com')).toEqual(['u_1'])
  expect(await find(ingest, 'asha@example')).toEqual([])
  expect(await find(ingest, '919800000012')).toEqual(['u_12'])
})

it("3.7: a person's timeline holds events, messages and unsubscribes, newest first, across pages", async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  await track(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'signup:1',
  })
  await track(setup, { event: 'signed_up', user_id: 'u_2' })
  await drainAll(setup)
  await v1(setup, 'unsubscribe', { user_id: 'u_1', medium: 'email' })
  // Older events, all at one moment, so the first page ends inside a tie.
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
     INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     SELECT ?1, 'old.' || i, 'opened', 'u_1', 5, 5, '{}' FROM n`,
  )
    .bind(setup.productId)
    .run()
  // Fixed times: the unsubscribe last, the message at its event's own time.
  await env.DB.batch(
    [
      'UPDATE events SET received_at = 1000 WHERE product_id = ?1 AND received_at > 1000',
      'UPDATE deliveries SET created_at = 1000 WHERE product_id = ?1',
      'UPDATE suppressions SET created_at = 2000 WHERE product_id = ?1',
    ].map((sql) => env.DB.prepare(sql).bind(setup.productId)),
  )

  type Item = {
    type: string
    at: string
    event?: { event_id: string; outcomes: unknown[] | null }
    delivery?: { rule_name: string; status: string }
    medium?: string
    source?: string
  }
  type Page = { items: Item[]; next_before: string | null }
  const first = await get<Page>(setup, '/users/u_1/timeline')
  expect(first.items).toHaveLength(50)
  expect(first.items.slice(0, 3)).toMatchObject([
    { type: 'unsubscribe', medium: 'email', source: 'api' },
    { type: 'message', delivery: { rule_name: 'Welcome', status: 'sent' } },
    {
      type: 'event',
      event: { event_id: 'signup:1', outcomes: [{ result: 'matched' }] },
    },
  ])
  const second = await get<Page>(
    setup,
    `/users/u_1/timeline?before=${encodeURIComponent(first.next_before ?? '')}`,
  )
  expect(second.items).toHaveLength(13)
  expect(second.next_before).toBeNull()
  const ids = [...first.items, ...second.items].flatMap(
    (item) => item.event?.event_id ?? [],
  )
  expect(new Set(ids).size).toBe(61)
})

type Delivery = { id: string; user_id: string }

it('3.6 and 3.5: messages are filtered by person and dates, and one message tells its steps', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
  })
  for (const userId of ['u_1', 'u_10', 'u_3']) {
    await track(setup, {
      event: 'signed_up',
      user_id: userId,
      event_id: newEventId(),
    })
  }
  await drainAll(setup)
  const day = 24 * 60 * 60 * 1000
  const start = Date.UTC(2026, 10, 1)
  for (const [userId, at] of [
    ['u_1', start],
    ['u_10', start + day],
    ['u_3', start + 2 * day],
  ] as const) {
    await env.DB.prepare(
      'UPDATE deliveries SET created_at = ?3 WHERE product_id = ?1 AND user_id = ?2',
    )
      .bind(setup.productId, userId, at)
      .run()
  }
  const list = async (query: string) =>
    (
      await get<{ deliveries: Delivery[] }>(setup, `/deliveries?${query}`)
    ).deliveries.map((delivery) => delivery.user_id)
  expect(await list('user_id=u_1')).toEqual(['u_1'])
  // `from` is included, `to` is not.
  expect(
    await list('from=2026-11-01T00:00:00Z&to=2026-11-03T00:00:00Z'),
  ).toEqual(['u_10', 'u_1'])
  expect(await list('status=skipped&from=2026-11-02T05:30:00%2B05:30')).toEqual(
    ['u_3', 'u_10'],
  )
  const refused = await call(
    'GET',
    `/api/products/${setup.productId}/deliveries?from=yesterday`,
    { session: setup.session },
  )
  expect(refused.status).toBe(400)

  const { deliveries } = await get<{ deliveries: Delivery[] }>(
    setup,
    '/deliveries?user_id=u_3',
  )
  const { steps } = await get<{ steps: { text: string }[] }>(
    setup,
    `/deliveries/${deliveries[0]?.id}`,
  )
  expect(steps.map((step) => step.text)).toEqual([
    'signed_up received',
    'Matched "Welcome"',
    'Skipped',
  ])
})

function testSend(
  ingest: Pick<SendIngest, 'session' | 'productId'>,
  channelId: string,
  to: string,
  message: Record<string, unknown>,
) {
  return call(
    'POST',
    `/api/products/${ingest.productId}/channels/${channelId}/test`,
    { session: ingest.session, body: { to, message } },
  )
}

it('3.9: Send test refuses the email of a person who unsubscribed, and only that', async () => {
  const setup = await newEmailSetup()
  const message = { subject: 'Hi', html: '<p>Hi</p>' }
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  await identifyOk(setup, 'u_2', { email: 'ravi@example.com' })
  await v1(setup, 'unsubscribe', { user_id: 'u_1', medium: 'email' })

  const refused = await testSend(
    setup,
    setup.channelId,
    ' Asha@Example.com',
    message,
  )
  expect(refused.status).toBe(409)
  const { error } = (await refused.json()) as {
    error: { code: string; message: string }
  }
  expect(error.code).toBe('unsubscribed')
  expect(error.message).toContain('u_1, who unsubscribed from emails')
  expect(emailsSent(setup.provider)).toEqual([])

  const sent = await testSend(
    setup,
    setup.channelId,
    'ravi@example.com',
    message,
  )
  expect(sent.status).toBe(200)
  await v1(setup, 'resubscribe', { user_id: 'u_1', medium: 'email' })
  await testSend(setup, setup.channelId, 'asha@example.com', message)
  expect(emailsSent(setup.provider)).toHaveLength(2)
})

it('3.9: a phone number is the same person however it is written', async () => {
  const graph = startGraph()
  const ingest = await newSendIngest()
  const channel = await connectOk(
    ingest.session,
    ingest.productId,
    'whatsapp_cloud',
    whatsAppConfig,
  )
  await identifyOk(ingest, 'u_1', { phone: '+91 98000-00001' })
  await v1(ingest, 'unsubscribe', { user_id: 'u_1', medium: 'whatsapp' })
  const refused = await testSend(ingest, channel.id, '91 (98000) 00001', {
    template_name: 'order_shipped',
    language: 'en_US',
  })
  expect(refused.status).toBe(409)
  expect(graph.sends).toEqual([])
})
