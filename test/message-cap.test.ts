import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call, login } from './api'
import {
  clearRuns,
  createFlowOk,
  flowCall,
  flowMessages,
  flowOf,
  handle,
  liveFlow,
  message,
  newFlowSetup,
  pump,
  pumpEvents,
  textsSent,
  tickPump,
  wait,
} from './flows'
import { mcpFor } from './mcp'
import { createRuleOk, deliveryRows, drainAll, type Setup } from './rules'
import { newEmailSetup } from './unsubscribe'
import { connectKind, day, minute, trackOk } from './waits'

/** The cap on messages per person (docs/RULES.md, "Message cap"). */

beforeEach(clearRuns)

afterEach(() => {
  vi.unstubAllGlobals()
})

type Owner = Pick<Setup, 'session' | 'productId'>

const capPath = (setup: Owner, medium = 'webhook') =>
  `/api/products/${setup.productId}/message-caps/${medium}`

async function cap(
  setup: Owner,
  messages: number,
  days: number,
  medium?: string,
) {
  const response = await call('PUT', capPath(setup, medium), {
    session: setup.session,
    body: { messages, days },
  })
  expect(response.status).toBe(200)
}

const enter = (setup: Setup, user_id = 'u_1', event = 'cart_abandoned') =>
  trackOk(setup, { event, user_id })

/** `sent`, `skipped frequency_cap`, sorted. */
const ends = async (setup: Owner) =>
  (await deliveryRows(setup.productId))
    .map(({ status, reason }) => [status, reason].filter(Boolean).join(' '))
    .sort()

it('two messages at the same moment and one place left: one goes out', async () => {
  const setup = await newFlowSetup()
  await cap(setup, 2, 7)
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'first' },
  })
  await enter(setup, 'u_1', 'signed_up')
  await pump(setup)
  expect(textsSent(setup)).toEqual(['first'])

  await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'rule' },
  })
  await enter(setup)
  await pumpEvents(setup)
  const both = setup.sends.take()
  expect(both).toHaveLength(2)
  const now = Date.now()
  // The second is handled while the request of the first is still open.
  const answer = globalThis.fetch
  vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
    const other = both.pop()
    if (other) await handle(setup.env, other, now)
    return answer(...request)
  })
  await handle(setup.env, both.shift(), now)
  expect(both).toEqual([])
  expect(await ends(setup)).toEqual(['sent', 'sent', 'skipped frequency_cap'])
  expect(textsSent(setup)).toHaveLength(2)

  // Someone else has their own places.
  await enter(setup, 'u_2')
  await pump(setup)
  expect(textsSent(setup)).toHaveLength(4)
})

it('a flow that is not counted takes no place, and is not stopped', async () => {
  const setup = await newFlowSetup()
  await cap(setup, 1, 7)
  await liveFlow(
    setup,
    flowOf([message('free', setup.channelId)], { not_counted: true }),
  )
  await enter(setup)
  await pump(setup)
  await liveFlow(setup, {
    ...flowOf([message('counted', setup.channelId)]),
    trigger: { event: 'signed_up' },
  })
  await enter(setup, 'u_1', 'signed_up')
  await pump(setup)
  await enter(setup, 'u_1', 'signed_up')
  await pump(setup)
  await enter(setup)
  await pump(setup)
  expect(textsSent(setup)).toEqual(['free', 'counted', 'free'])
  expect(await flowMessages(setup.productId)).toEqual([
    'counted sent',
    'counted skipped frequency_cap',
    'free sent',
    'free sent',
  ])
})

it('a place is free again after the days, and a skipped message does not end the flow', async () => {
  const setup = await newFlowSetup()
  await liveFlow(
    setup,
    flowOf([
      message('s1', setup.channelId),
      wait('s2', 86_400),
      message('s3', setup.channelId),
      wait('s4', 86_400),
      message('s5', setup.channelId),
    ]),
  )
  const start = Date.now()
  await enter(setup)
  await pump(setup, start)
  // A cap that is set now knows the message before it.
  await cap(setup, 1, 2)
  await tickPump(setup, start + day)
  await tickPump(setup, start + 2 * day)
  expect(await flowMessages(setup.productId)).toEqual([
    's1 sent',
    's3 skipped frequency_cap',
    's5 sent',
  ])
})

it('only what went out on that medium counts, not what failed', async () => {
  const setup = await newFlowSetup()
  await cap(setup, 1, 7)
  const other = await connectKind(setup, 'fake', 'Fake')
  await trackOk(setup, {
    event: 'hello',
    user_id: 'u_1',
    traits: { fake_id: 'f_1' },
  })
  await pump(setup)
  for (const [event_name, channel_id, sent] of [
    ['one', setup.channelId, { text: 'one' }],
    ['two', other, { outcome: 'sent' }],
    ['three', setup.channelId, { text: 'three' }],
  ] as const) {
    await createRuleOk(setup, { event_name, channel_id, message: sent })
  }
  setup.receiver.reply(400)
  await enter(setup, 'u_1', 'one')
  await pump(setup)
  setup.receiver.reply(200)
  await enter(setup, 'u_1', 'two')
  await enter(setup, 'u_1', 'three')
  await pump(setup)
  expect(
    (await deliveryRows(setup.productId)).map((row) => row.status),
  ).toEqual(['failed', 'sent', 'sent'])
})

it('a retry looks at the cap again, and does not count itself', async () => {
  const setup = await newFlowSetup()
  await cap(setup, 1, 7)
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'late' },
  })
  setup.receiver.reply(503)
  const start = Date.now()
  await enter(setup, 'u_1', 'signed_up')
  await enter(setup, 'u_1', 'signed_up')
  await pump(setup, start)
  expect(await ends(setup)).toEqual(['scheduled', 'scheduled'])
  setup.receiver.reply(200)
  await tickPump(setup, start + minute)
  expect(await ends(setup)).toEqual(['sent', 'skipped frequency_cap'])
})

it('is set and removed on Settings, by the owner only, and is in the log', async () => {
  const setup = await newFlowSetup()
  const list = async () => {
    const response = await call(
      'GET',
      `/api/products/${setup.productId}/message-caps`,
      { session: setup.session },
    )
    return ((await response.json()) as { message_caps: unknown[] }).message_caps
  }
  const none = await list()
  expect(none).toContainEqual({
    medium: 'whatsapp',
    messages_name: 'WhatsApp messages',
    cap: null,
  })
  for (const [body, code] of [
    [{ messages: 0, days: 7 }, 'invalid_messages'],
    [{ messages: 1.5, days: 7 }, 'invalid_messages'],
    [{ messages: null, days: 7 }, 'invalid_messages'],
    [{ messages: 2, days: 31 }, 'invalid_days'],
    [{ messages: 2 }, 'invalid_days'],
  ] as const) {
    const refused = await call('PUT', capPath(setup), {
      session: setup.session,
      body,
    })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: { code } })
  }
  const body = { messages: 2, days: 7 }
  const pigeon = await call('PUT', capPath(setup, 'pigeon'), {
    session: setup.session,
    body,
  })
  expect(await pigeon.json()).toMatchObject({
    error: { code: 'invalid_medium' },
  })
  const { session } = await login()
  expect((await call('PUT', capPath(setup), { session, body })).status).toBe(
    404,
  )

  await cap(setup, 2, 7, 'whatsapp')
  await cap(setup, 3, 7, 'whatsapp')
  expect(await list()).toContainEqual({
    medium: 'whatsapp',
    messages_name: 'WhatsApp messages',
    cap: { messages: 3, days: 7 },
  })
  const mcp = await mcpFor(setup)
  expect((await mcp.tool('check_setup')).json.message_caps).toEqual(
    await list(),
  )
  const removed = await call('DELETE', capPath(setup, 'whatsapp'), {
    session: setup.session,
  })
  expect(removed.status).toBe(200)
  expect(await list()).toEqual(none)
  const { results } = await env.DB.prepare(
    `SELECT details FROM changes WHERE product_id = ?1 AND details LIKE '%message_cap%'`,
  )
    .bind(setup.productId)
    .all()
  expect(results).toEqual(
    Array(3).fill({
      details: '{"fields":["message_cap"],"medium":"whatsapp"}',
    }),
  )
})

it('Test shows where the person stands, for a flow and for a rule', async () => {
  const setup = await newFlowSetup()
  await cap(setup, 1, 7)
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'rule' },
  })
  const event_id = await enter(setup)
  await pump(setup)
  const test = async (more: object) => {
    const { id } = await createFlowOk(
      setup,
      flowOf([message('s1', setup.channelId)], more),
    )
    const response = await flowCall(setup, 'POST', `/${id}/test`, { event_id })
    return ((await response.json()) as { path: unknown[] }).path[0]
  }
  const stop = { code: 'frequency_cap', fix: { link: { place: 'settings' } } }
  expect(await test({})).toMatchObject({
    cap: { messages: 1, days: 7, sent: 1 },
    stops: [stop],
  })
  expect(await test({ not_counted: true })).toMatchObject({
    cap: null,
    stops: [],
  })
  const tried = await call(
    'POST',
    `/api/products/${setup.productId}/rules/${rule.id}/test`,
    { session: setup.session, body: { event_id } },
  )
  expect(await tried.json()).toMatchObject({ stops: [stop] })
})

it('counts by address: two user ids with one share a cap, whoever is asked', async () => {
  const setup = await newEmailSetup()
  await cap(setup, 1, 7, 'email')
  const { id } = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { subject: 'Hi', html: '<p>Your cart</p>' },
  })
  const send = async (user_id: string, email: string) => {
    const event_id = await trackOk(setup, {
      event: 'cart_abandoned',
      user_id,
      traits: { email },
    })
    await drainAll(setup)
    return event_id
  }
  await send('u_1', 'asha@example.com')
  expect(await ends(setup)).toEqual(['sent'])
  const event_id = await send('u_2', ' ASHA@Example.com')
  expect(await ends(setup)).toEqual(['sent', 'skipped frequency_cap'])
  const tried = await call(
    'POST',
    `/api/products/${setup.productId}/rules/${id}/test`,
    { session: setup.session, body: { event_id } },
  )
  expect(await tried.json()).toMatchObject({
    stops: [{ code: 'frequency_cap' }],
  })
  // One user id, another address: its own places.
  await send('u_1', 'asha@work.example')
  expect(await ends(setup)).toEqual(['sent', 'sent', 'skipped frequency_cap'])

  // A message from before the address was noted counts for its user.
  await env.DB.prepare(
    'UPDATE deliveries SET counted_to = NULL WHERE product_id = ?1',
  )
    .bind(setup.productId)
    .run()
  await send('u_2', 'asha@example.com')
  await send('u_1', 'asha@third.example')
  expect(await ends(setup)).toEqual([
    'sent',
    'sent',
    'sent',
    'skipped frequency_cap',
    'skipped frequency_cap',
  ])
})
