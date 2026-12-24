import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { channelsPath } from './channels'
import { fakeCalls } from './fixtures/fake-channel'
import { sendSample } from './home'
import { consume, track } from './ingest'
import {
  createRuleOk,
  deliveryRows,
  newWebhookSetup,
  patchRule,
  removeChannel,
  rulesPath,
  type Setup,
} from './rules'

/** KWIK-2170 4.5 and 4.6: Test on one event, and how much a rule would match before it is on. */

afterEach(() => {
  vi.unstubAllGlobals()
  fakeCalls.length = 0
})

type Tried = {
  event: { event_id: string; user_id: string }
  fields: { key: string; value: string | null }[]
  stops: { code: string; sentence: string }[]
  tested_at: string | null
}

function test(setup: Setup, ruleId: string, eventId: string) {
  return call('POST', `${rulesPath(setup.productId, ruleId)}/test`, {
    session: setup.session,
    body: { event_id: eventId },
  })
}

async function testOk(setup: Setup, ruleId: string, eventId: string) {
  const response = await test(setup, ruleId, eventId)
  expect(response.status).toBe(200)
  return (await response.json()) as Tried
}

async function testedAt(ruleId: string) {
  const row = await env.DB.prepare('SELECT tested_at FROM rules WHERE id = ?')
    .bind(ruleId)
    .first<{ tested_at: number | null }>()
  return row?.tested_at
}

async function reach(setup: Setup, ruleId: string) {
  const response = await call(
    'GET',
    `${rulesPath(setup.productId, ruleId)}/reach`,
    { session: setup.session },
  )
  expect(response.status).toBe(200)
  return response.json()
}

async function arrive(setup: Setup, body: Record<string, unknown>) {
  await track(setup, { event: 'signed_up', user_id: 'u_1', ...body })
  await consume(setup.queue.take(), setup.env)
}

async function connectFake(setup: Setup): Promise<string> {
  const response = await call('POST', channelsPath(setup.productId), {
    session: setup.session,
    body: {
      kind: 'fake',
      name: 'Fake',
      config: { account: 'Acme', token: 'good' },
    },
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { channel: { id: string } }).channel.id
}

it('4.5: Test shows the message, sends nothing, and keeps only tested_at until an edit', async () => {
  const setup = await newWebhookSetup()
  await arrive(setup, { event_id: 'e1', traits: { first_name: 'Asha' } })
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
    enabled: false,
  })
  expect(await testedAt(rule.id)).toBeNull()

  const tried = await testOk(setup, rule.id, 'e1')
  expect(tried.stops).toEqual([])
  expect(tried.fields).toMatchObject([{ key: 'text', value: 'Hi Asha' }])
  expect(tried.tested_at).not.toBeNull()
  expect(await testedAt(rule.id)).toEqual(expect.any(Number))
  expect(setup.receiver.received).toEqual([])
  expect(setup.sends.sent).toEqual([])
  expect(await deliveryRows(setup.productId)).toEqual([])

  // On and off change nothing in the rule; an edit does.
  await patchRule(setup, rule.id, { enabled: true })
  await patchRule(setup, rule.id, { enabled: false })
  expect(await testedAt(rule.id)).toEqual(expect.any(Number))
  await patchRule(setup, rule.id, { message: { text: 'Hello' } })
  expect(await testedAt(rule.id)).toBeNull()
})

it('4.5: Test names everything that would stop it', async () => {
  const setup = await newWebhookSetup()
  const channelId = await connectFake(setup)
  await arrive(setup, { event_id: 'e1', properties: { total: 200 } })
  await env.DB.prepare(
    `INSERT INTO suppressions (product_id, medium, user_id, source, created_at)
     VALUES (?, 'fake', 'u_1', 'dashboard', ?)`,
  )
    .bind(setup.productId, Date.now())
    .run()
  fakeCalls.length = 0
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    conditions: [
      { path: 'properties.total', op: 'gte', value: 1000 },
      { path: 'properties.plan', op: 'eq', value: 'pro' },
    ],
    channel_id: channelId,
    message: { outcome: 'sent' },
    enabled: false,
  })
  const { stops } = await testOk(setup, rule.id, 'e1')
  expect(stops.map((stop) => stop.code)).toEqual([
    'condition_failed',
    'condition_failed',
    'no_address',
    'unsubscribed',
  ])
  expect(stops[0]?.sentence).toBe(
    'properties.total was 200, needs at least 1000.',
  )
  expect(fakeCalls).toEqual([])

  await removeChannel(setup, channelId)
  expect((await testOk(setup, rule.id, 'e1')).stops).toMatchObject([
    { code: 'channel_removed' },
  ])
})

it('4.5: Test names a value that is missing, and leaves its tag in the message', async () => {
  const setup = await newWebhookSetup()
  await arrive(setup, { event_id: 'e1' })
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
    enabled: false,
  })
  const { stops, fields } = await testOk(setup, rule.id, 'e1')
  expect(stops.map((stop) => stop.code)).toEqual(['missing_variable'])
  expect(stops[0]?.sentence).toContain('{{ user.traits.first_name }}')
  expect(fields[0]?.value).toContain('first_name')
})

it('4.5: only an event of the rule can be chosen, and a refused Test ticks nothing', async () => {
  const setup = await newWebhookSetup()
  await arrive(setup, { event: 'other', event_id: 'e1' })
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  for (const eventId of ['e1', 'nothing']) {
    const response = await test(setup, rule.id, eventId)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_event_id' },
    })
  }
  expect(await testedAt(rule.id)).toBeNull()
})

it('4.6: reach counts the last 7 days and tries the latest events, samples left out', async () => {
  const setup = await newWebhookSetup()
  await sendSample(setup)
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    conditions: [{ path: 'properties.total', op: 'gte', value: 1000 }],
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  expect(await reach(setup, rule.id)).toEqual({
    event_name: 'signed_up',
    arrived: 0,
    tried: 0,
    matched: 0,
  })
  await arrive(setup, { event_id: 'big', properties: { total: 1200 } })
  await arrive(setup, { event_id: 'small', properties: { total: 5 } })
  await arrive(setup, { event_id: 'old', properties: { total: 2000 } })
  const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000
  await env.DB.prepare(
    "UPDATE events SET received_at = ?1, occurred_at = ?1 WHERE product_id = ?2 AND event_id = 'old'",
  )
    .bind(eightDaysAgo, setup.productId)
    .run()
  expect(await reach(setup, rule.id)).toMatchObject({
    arrived: 2,
    tried: 3,
    matched: 2,
  })
})

it('4.6: reach tries the latest 500 at most', async () => {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 510)
     INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     SELECT ?1, 'n' || i, 'signed_up', 'u_1', ?2 + i, ?2 + i, '{}' FROM n`,
  )
    .bind(setup.productId, Date.now() - 60_000)
    .run()
  expect(await reach(setup, rule.id)).toMatchObject({
    arrived: 510,
    tried: 500,
    matched: 500,
  })
})
