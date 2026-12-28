import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { queueMessageEvents } from '../src/worker/pipeline/message-events'
import { unsubscribeUrlFor } from '../src/worker/unsubscribe/token'
import { deleteUser } from '../src/worker/user-data'
import { call } from './api'
import { callback, change, newWhatsApp, seconds, type WhatsApp } from './graph'
import { identify } from './ingest'
import { mcpFor } from './mcp'
import { insertRow, productRows } from './retention'
import { consumeSends, drainAll, newWebhookSetup } from './rules'
import { identifyOk, suppressionRows, v1 } from './unsubscribe'
import { minute } from './waits'

/** KWIK-2545 C16: one event to the product's URL when a person unsubscribes or subscribes again (docs/MESSAGE_EVENTS.md). */

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM message_events'),
    env.DB.prepare('DELETE FROM message_event_urls'),
  ])
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const waId = '919800000000'
const now = Math.floor(Date.now() / 1000) * 1000

async function withUrl(url = true): Promise<WhatsApp> {
  const setup = await newWhatsApp()
  if (url) {
    await insertRow('message_event_urls', {
      product_id: setup.productId,
      url: 'https://app.example.com/events',
      secret: 'sealed',
      created_at: now,
      updated_at: now,
    })
  }
  await person(setup, 'u1', '+91 98000-00000')
  return setup
}

async function person(setup: WhatsApp, user_id: string, phone: string) {
  await identify(setup, { user_id, traits: { phone } })
  await drainAll(setup)
}

const rowsOf = async (setup: WhatsApp) =>
  (await productRows(setup.productId)).message_events ?? []

/** The events stored since the last call, without what is the same in all of them. */
async function events(setup: WhatsApp) {
  const rows = await rowsOf(setup)
  await env.DB.prepare('DELETE FROM message_events').run()
  return rows.map(({ type, body }) => {
    const { source, user_ids, address, ...rest } = JSON.parse(String(body))
    expect(rest).toEqual({ medium: 'whatsapp', reach: 'everything' })
    return [type, source, user_ids.join(), address]
  })
}

async function page(setup: WhatsApp, action = '') {
  const link = await unsubscribeUrlFor(setup.env, {
    productId: setup.productId,
    medium: 'whatsapp',
    userId: 'u1',
  })
  const path = new URL(String(link)).pathname
  return call('POST', `${path}${action}`, { env: setup.env })
}

const reply = (body: string, at: number, from = waId) =>
  change({
    messages: [{ from, timestamp: seconds(at), type: 'text', text: { body } }],
  })

const preference = (value: string, at: number) =>
  change(
    {
      user_preferences: [
        {
          wa_id: waId,
          category: 'marketing_messages',
          value,
          timestamp: at / 1000,
        },
      ],
    },
    undefined,
    'user_preferences',
  )

const onPage = (setup: WhatsApp, method: string) =>
  call(
    method,
    `/api/products/${setup.productId}/users/u1/suppressions/whatsapp`,
    { session: setup.session },
  )

/** A person approves what an agent has to ask for. */
async function asAgent(setup: WhatsApp, name: string) {
  const mcp = await mcpFor(setup, 'build')
  const input = { user_id: 'u1', medium: 'whatsapp' }
  const { json } = await mcp.tool(name, input)
  if (json.status !== 'needs_approval') return
  await call(
    'POST',
    `/api/products/${setup.productId}/approvals/${json.approval_id}/approve`,
    { session: setup.session },
  )
}

type Do = (setup: WhatsApp) => Promise<unknown>

it.each<[string, Do, Do]>([
  ['link', (setup) => page(setup), (setup) => page(setup, '/resubscribe')],
  [
    'reply',
    (setup) => callback(setup, reply('STOP', now - 60_000)),
    (setup) => callback(setup, reply('START', now)),
  ],
  [
    'provider',
    (setup) => callback(setup, preference('stop', now - 60_000)),
    (setup) => callback(setup, preference('resume', now)),
  ],
  [
    'dashboard',
    (setup) => onPage(setup, 'POST'),
    (setup) => onPage(setup, 'DELETE'),
  ],
  [
    'agent',
    (setup) => asAgent(setup, 'unsubscribe_person'),
    (setup) => asAgent(setup, 'resubscribe_person'),
  ],
])(
  '%s: one event for the unsubscribe and one for the way back, none for a repeat',
  async (source, stop, start) => {
    const setup = await withUrl()
    await stop(setup)
    await stop(setup)
    expect(await suppressionRows(setup.productId)).toHaveLength(1)
    expect(await events(setup)).toEqual([['unsubscribed', source, 'u1', waId]])
    await start(setup)
    await start(setup)
    expect(await suppressionRows(setup.productId)).toEqual([])
    expect(await events(setup)).toEqual([
      // An agent's request is carried out by the person who approves it.
      ['resubscribed', source === 'agent' ? 'dashboard' : source, 'u1', waId],
    ])

    const plain = await withUrl(false)
    await stop(plain)
    await start(plain)
    expect(await rowsOf(plain)).toEqual([])
  },
)

it("the customer's own API call makes no event, by user or by address", async () => {
  const setup = await withUrl()
  for (const whom of [{ user_id: 'u1' }, { addresses: [waId] }]) {
    for (const action of ['unsubscribe', 'resubscribe'] as const) {
      const response = await v1(setup, action, { ...whom, medium: 'whatsapp' })
      expect(response.status).toBe(200)
    }
  }
  expect(await rowsOf(setup)).toEqual([])
})

it('names everyone a STOP reaches in one event, and only who changed', async () => {
  const setup = await withUrl()
  await person(setup, 'u2', waId)
  await onPage(setup, 'POST')
  await events(setup)
  await callback(setup, reply('STOP', now - 60_000))
  expect(await events(setup)).toEqual([['unsubscribed', 'reply', 'u2', waId]])
  await callback(setup, reply('START', Date.now() + 1000))
  expect(await events(setup)).toEqual([
    ['resubscribed', 'reply', 'u1,u2', waId],
  ])
  // Written before a STOP it arrives after: nobody comes back.
  await callback(setup, reply('STOP', now))
  await events(setup)
  await callback(setup, reply('START', now - 30_000))
  expect(await events(setup)).toEqual([])
})

it('a way back that removes the unsubscribe of an address is an event too, whoever has it', async () => {
  const setup = await withUrl()
  const stop = (address: string) =>
    v1(setup, 'unsubscribe', { addresses: [address], medium: 'whatsapp' })
  await stop(waId)
  await onPage(setup, 'DELETE')
  expect(await events(setup)).toEqual([
    ['resubscribed', 'dashboard', 'u1', waId],
  ])
  await stop('919811111111')
  await callback(setup, reply('START', Date.now() + 1000, '919811111111'))
  expect(await events(setup)).toEqual([
    ['resubscribed', 'reply', '', '919811111111'],
  ])
})

it('two changes in one request sort by their time in the order they were made', async () => {
  const setup = await withUrl()
  const both = reply('STOP', now)
  both.entry.push(...reply('START', now).entry)
  await callback(setup, both)
  const rows = (await rowsOf(setup)) as { type: string; at: number }[]
  rows.sort((a, b) => a.at - b.at)
  expect(rows.map((row) => row.type)).toEqual(['unsubscribed', 'resubscribed'])
  expect(rows[0]?.at).not.toBe(rows[1]?.at)
})

it('deleting a user removes them from the events that wait', async () => {
  const setup = await withUrl()
  await person(setup, 'u2', waId)
  await callback(setup, reply('STOP', now))
  await deleteUser(setup.env, setup.productId, 'u1', null)
  const [left] = await rowsOf(setup)
  expect(JSON.parse(String(left?.body)).user_ids).toEqual(['u2'])
  await deleteUser(setup.env, setup.productId, 'u2', null)
  expect(await rowsOf(setup)).toEqual([])
})

it('is posted signed like the others, and again with the same id until the URL recovers', async () => {
  const setup = await newWebhookSetup()
  const url = 'https://app.example.com/message-events'
  const saved = await call(
    'PUT',
    `/api/products/${setup.productId}/message-events`,
    {
      session: setup.session,
      body: { url, secret: 'events_secret_0123456789' },
    },
  )
  expect(saved.status).toBe(200)
  await identifyOk(setup, 'u_1', { email: 'Asha@Example.com' })
  await drainAll(setup)
  setup.receiver.received.length = 0
  await call(
    'POST',
    `/api/products/${setup.productId}/users/u_1/suppressions/email`,
    { session: setup.session },
  )
  const start = Date.now()
  const run = async (at: number) => {
    vi.useFakeTimers({ toFake: ['Date'], now: at })
    await queueMessageEvents(setup.env, at)
    await consumeSends(setup.sends.take(), setup.env)
    vi.useRealTimers()
    return setup.receiver.received
      .splice(0)
      .map(({ headers, body }) => ({ headers, body: JSON.parse(body) }))
  }
  setup.receiver.reply(500)
  const [first] = await run(start)
  expect(first?.body).toEqual({
    id: expect.stringMatching(/^mev_[0-9a-f]{32}$/),
    type: 'subscription.unsubscribed',
    at: expect.stringMatching(/Z$/),
    product_id: setup.productId,
    medium: 'email',
    reach: 'everything',
    source: 'dashboard',
    user_ids: ['u_1'],
    address: 'asha@example.com',
  })
  expect(first?.headers.get('idempotency-key')).toBe(first?.body.id)
  expect(first?.headers.get('x-catalyst-signature')).toMatch(/^sha256=/)
  setup.receiver.reply(200)
  expect((await run(start + minute)).map(({ body }) => body)).toEqual([
    first?.body,
  ])
  expect(await run(start + 60 * minute)).toEqual([])
})
