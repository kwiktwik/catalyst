import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { queueMessageEvents } from '../src/worker/pipeline/message-events'
import { applyReceipts } from '../src/worker/pipeline/receipts'
import { call, login } from './api'
import { clearRuns, message, publishOk, pump } from './flows'
import { mcpFor } from './mcp'
import { productRows } from './retention'
import {
  consumeSends,
  createRuleOk,
  drainAll,
  newWebhookSetup,
  type Setup,
} from './rules'
import { identifyOk } from './unsubscribe'
import { day, minute, onlyDelivery, setDelivery, trackOk } from './waits'

/** Message events (docs/MESSAGE_EVENTS.md): what became of a message, posted to the customer's server. */

beforeEach(async () => {
  await clearRuns()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM message_events'),
    env.DB.prepare('DELETE FROM message_event_urls'),
  ])
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const url = 'https://app.example.com/message-events'
const secret = 'events_secret_0123456789'

function put(setup: Setup, body: object, session = setup.session) {
  return call('PUT', `/api/products/${setup.productId}/message-events`, {
    session,
    body,
  })
}

async function read(setup: Setup) {
  const path = `/api/products/${setup.productId}/message-events`
  const response = await call('GET', path, { session: setup.session })
  return ((await response.json()) as { message_events: unknown }).message_events
}

/** A product with the URL set and a rule for `signed_up`. */
async function withUrl() {
  const setup = await newWebhookSetup()
  expect((await put(setup, { url, secret })).status).toBe(200)
  setup.receiver.received.length = 0
  const rule = await createRuleOk(setup, {
    name: 'Hello',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  return { setup, rule }
}

/** What reached the URL since the last call. */
function posts(setup: Setup) {
  const all = setup.receiver.received
  const mine = all.filter((request) => request.url === url)
  all.length = 0
  return mine.map((request) => ({
    request,
    body: JSON.parse(request.body) as Record<string, unknown>,
  }))
}

const types = (setup: Setup) => posts(setup).map(({ body }) => body.type)

/** One minute of the cron and what it queued, at `now`. */
async function run(setup: Setup, now = Date.now()) {
  vi.useFakeTimers({ toFake: ['Date'], now })
  await queueMessageEvents(setup.env, now)
  const queued = setup.sends.take()
  if (queued.length > 0) await consumeSends(queued, setup.env)
  vi.useRealTimers()
  return queued
}

const waiting = async (setup: Setup) =>
  (await productRows(setup.productId)).message_events ?? []

it('posts one signed event for sent, delivered and read, with the ids of the message', async () => {
  const { setup, rule } = await withUrl()
  await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'evt_1',
  })
  await drainAll(setup)
  const { id } = await onlyDelivery(setup.productId)
  await run(setup)
  const [sent, ...more] = posts(setup)
  expect(more).toEqual([])
  expect(sent?.body).toEqual({
    id: expect.stringMatching(/^mev_[0-9a-f]{32}$/),
    type: 'message.sent',
    at: expect.stringMatching(/Z$/),
    product_id: setup.productId,
    delivery_id: id,
    rule: { id: rule.id, name: 'Hello' },
    flow: null,
    step_id: null,
    event_id: 'evt_1',
    user_id: 'u_1',
    provider_message_id: null,
    reason: null,
    transactional: false,
  })
  // Checked as docs/CHANNELS.md tells a server to, with no product code.
  const { headers, body } = sent?.request ?? {
    headers: new Headers(),
    body: '',
  }
  const bytes = (text: string) => new TextEncoder().encode(text)
  const key = await crypto.subtle.importKey(
    'raw',
    bytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    bytes(`${headers.get('x-catalyst-timestamp')}.${body}`),
  )
  const hex = [...new Uint8Array(mac)].map((byte) =>
    byte.toString(16).padStart(2, '0'),
  )
  expect(headers.get('x-catalyst-signature')).toBe(`sha256=${hex.join('')}`)
  expect(headers.get('idempotency-key')).toBe(sent?.body.id)

  await setDelivery(id, { provider_message_id: 'wamid.1' })
  const at = Date.now()
  const receipt = { id: 'wamid.1', status: 'read' as const, at }
  const receipts = {
    type: 'receipts' as const,
    product_id: setup.productId,
    receipts: [receipt, receipt],
  }
  await applyReceipts(setup.env, receipts, at)
  await run(setup)
  const later = posts(setup).map((post) => post.body)
  expect(later.map((event) => event.type).sort()).toEqual([
    'message.delivered',
    'message.read',
  ])
  expect(later[0]).toMatchObject({
    provider_message_id: 'wamid.1',
    at: new Date(at).toISOString(),
  })
  // Everything went out, so nothing is left to post.
  expect(await run(setup)).toEqual([])
  expect(await read(setup)).toMatchObject({ waiting: 0, last_error: null })
})

it('posts skipped and failed with the reason, also a failure the provider reports later', async () => {
  const { setup } = await withUrl()
  await createRuleOk(setup, {
    event_name: 'name_wanted',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
  })
  await trackOk(setup, { event: 'name_wanted', user_id: 'u_1' })
  await drainAll(setup)
  await run(setup)
  expect(posts(setup).map((post) => post.body)).toMatchObject([
    { type: 'message.skipped', reason: 'missing_variable' },
  ])

  await clearRuns()
  setup.receiver.reply(400)
  await trackOk(setup, { event: 'signed_up', user_id: 'u_2' })
  await drainAll(setup)
  setup.receiver.reply(200)
  await run(setup)
  expect(posts(setup).map((post) => post.body)).toMatchObject([
    { type: 'message.failed', reason: 'The webhook answered 400.' },
  ])

  await clearRuns()
  await trackOk(setup, { event: 'signed_up', user_id: 'u_3' })
  await drainAll(setup)
  const { id } = await onlyDelivery(setup.productId)
  await setDelivery(id, { provider_message_id: 'wamid.3' })
  const now = Date.now()
  const failed = { id: 'wamid.3', status: 'failed' as const, at: now }
  const receipts = [{ ...failed, reason: 'Blocked.' }]
  const { productId } = setup
  await applyReceipts(
    setup.env,
    { type: 'receipts', product_id: productId, receipts },
    now,
  )
  await run(setup)
  expect(posts(setup).map((post) => post.body)).toMatchObject([
    { type: 'message.sent' },
    { type: 'message.failed', reason: 'Blocked.' },
  ])
})

it("names the flow, the step and the kind of a flow's message", async () => {
  const { setup: made } = await withUrl()
  const setup = {
    ...made,
    env: { ...made.env, PREVIEW_FEATURES: 'flows,transactional' },
  }
  const first = message('first', setup.channelId)
  const created = await call('POST', `/api/products/${setup.productId}/flows`, {
    session: setup.session,
    env: setup.env,
    body: {
      name: 'Cart reminder',
      draft: {
        trigger: { event: 'cart_abandoned' },
        steps: [{ ...first, transactional: true }],
      },
    },
  })
  const { flow: draft } = (await created.json()) as { flow: { id: string } }
  const flow = await publishOk(setup, draft.id)
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pump(setup)
  await run(setup)
  expect(posts(setup).map((post) => post.body)).toMatchObject([
    {
      type: 'message.sent',
      rule: null,
      flow: { id: flow.id, name: flow.name },
      step_id: 'first',
      transactional: true,
    },
  ])
})

it('tries an event again when the URL fails, with the same id, until it recovers', async () => {
  const { setup } = await withUrl()
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  const start = Date.now()
  setup.receiver.reply(500)
  await run(setup, start)
  const [first] = posts(setup)
  expect(first?.body.type).toBe('message.sent')
  expect(await read(setup)).toMatchObject({
    waiting: 1,
    last_ok_at: null,
    last_error: 'The URL answered 500.',
  })

  // Not before its next try is due, a minute later; then five minutes after that one.
  expect(await run(setup, start + minute - 1)).toEqual([])
  setup.receiver.reply('network')
  await run(setup, start + minute)
  expect(posts(setup)[0]?.body).toEqual(first?.body)
  expect(await run(setup, start + 6 * minute - 1)).toEqual([])

  setup.receiver.reply(200)
  await run(setup, start + 6 * minute)
  const [last] = posts(setup)
  expect(last?.body).toEqual(first?.body)
  expect(last?.request.headers.get('idempotency-key')).toBe(first?.body.id)
  expect(await read(setup)).toMatchObject({
    waiting: 0,
    last_ok_at: new Date(start + 6 * minute).toISOString(),
    last_error: null,
  })
})

it('gives an event up after eight tries, about two days', async () => {
  const { setup } = await withUrl()
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  setup.receiver.reply(500)
  let now = Date.now()
  let tries = 0
  for (let step = 0; step < 12; step++) {
    if ((await run(setup, now)).length > 0) tries += posts(setup).length
    now += day
  }
  expect(tries).toBe(8)
  expect(await waiting(setup)).toEqual([])
})

it('stops after one round when the URL is down, and posts all once it is back', async () => {
  const { setup } = await withUrl()
  for (let n = 0; n < 25; n++) {
    await trackOk(setup, { event: 'signed_up', user_id: `u_${n}` })
  }
  await drainAll(setup)
  posts(setup)
  const start = Date.now()
  setup.receiver.reply(503)
  await run(setup, start)
  expect(posts(setup)).toHaveLength(5)
  expect(await run(setup, start + minute - 1)).toEqual([])
  expect(await waiting(setup)).toHaveLength(25)

  setup.receiver.reply(200)
  await run(setup, start + minute)
  // A full page asks for the next one by itself.
  const next = setup.sends.take()
  expect(next).toHaveLength(1)
  await consumeSends(next, setup.env)
  const ids = posts(setup).map((post) => post.body.id)
  expect(new Set(ids).size).toBeGreaterThanOrEqual(20)
  await run(setup, start + minute)
  expect(await waiting(setup)).toEqual([])
})

it('stores and posts nothing without a URL, and drops what waited when it is removed', async () => {
  const plain = await newWebhookSetup()
  await createRuleOk(plain, {
    event_name: 'signed_up',
    channel_id: plain.channelId,
    message: { text: 'Hi' },
  })
  await trackOk(plain, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(plain)
  expect((await onlyDelivery(plain.productId)).status).toBe('sent')
  expect(await waiting(plain)).toEqual([])
  expect(await run(plain)).toEqual([])
  expect(await read(plain)).toBeNull()

  await clearRuns()
  const { setup } = await withUrl()
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  expect(await waiting(setup)).toHaveLength(1)
  const path = `/api/products/${setup.productId}/message-events`
  const removed = await call('DELETE', path, { session: setup.session })
  expect(removed.status).toBe(200)
  expect(await waiting(setup)).toEqual([])
  expect(await read(setup)).toBeNull()
  posts(setup)
  await trackOk(setup, { event: 'signed_up', user_id: 'u_2' })
  await drainAll(setup)
  await run(setup)
  expect(types(setup)).toEqual([])
})

it('saves only a URL that answers the signed ping, keeps the secret to itself, and logs the change', async () => {
  const setup = await newWebhookSetup()
  const refused = async (body: object) => {
    const response = await put(setup, body)
    const { error } = (await response.json()) as { error: { code: string } }
    return `${response.status} ${error.code}`
  }
  expect(await refused({ url })).toBe('400 invalid_secret')
  expect(await refused({ url, secret: 'short' })).toBe('422 verify_failed')
  for (const bad of ['http://app.example.com', 'https://10.0.0.1/x', 'x']) {
    expect(await refused({ url: bad, secret })).toBe('422 verify_failed')
  }
  setup.receiver.reply(404)
  expect(await refused({ url, secret })).toBe('422 verify_failed')
  expect(await read(setup)).toBeNull()

  setup.receiver.reply(200)
  setup.receiver.received.length = 0
  const saved = await put(setup, { url, secret })
  expect(posts(setup).map((post) => post.body)).toEqual([{ type: 'ping' }])
  expect(await saved.text()).not.toContain(secret)
  // Another URL with the secret that is stored.
  const moved = await put(setup, { url: `${url}/2`, secret: '' })
  expect(await moved.json()).toMatchObject({
    message_events: { url: `${url}/2` },
  })
  expect(
    setup.receiver.received[0]?.headers.get('x-catalyst-signature'),
  ).toBeTruthy()

  const rows = await productRows(setup.productId)
  expect(JSON.stringify(rows)).not.toContain(secret)
  expect(rows.changes?.filter((row) => row.action === 'edited')).toEqual([
    expect.objectContaining({
      action: 'edited',
      details: '{"fields":["message_events"]}',
    }),
    expect.objectContaining({ action: 'edited' }),
  ])

  const mcp = await mcpFor(setup, 'read')
  expect((await mcp.tool('check_setup')).json.message_events).toMatchObject({
    url: `${url}/2`,
    waiting: 0,
  })
  const other = await login()
  expect((await put(setup, { url, secret }, other.session)).status).toBe(404)
})

it('a deleted user leaves no event behind', async () => {
  const { setup } = await withUrl()
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  for (const user_id of ['u_1', 'u_2']) {
    await trackOk(setup, { event: 'signed_up', user_id })
  }
  await drainAll(setup)
  const response = await call('DELETE', '/v1/users/u_1', {
    env: setup.env,
    headers: { authorization: `Bearer ${setup.key}` },
  })
  expect(response.status).toBe(200)
  expect((await waiting(setup)).map((row) => row.user_id)).toEqual(['u_2'])
})
