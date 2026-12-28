import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isHeldOut } from '../src/worker/flows/holdout'
import { prune } from '../src/worker/pipeline'
import { queueMessageEvents } from '../src/worker/pipeline/message-events'
import { call } from './api'
import {
  clearRuns,
  flowOf,
  liveFlow,
  message,
  newFlowSetup,
  pump,
} from './flows'
import { insertRow, productRows } from './retention'
import {
  consumeSends,
  createRuleOk,
  drainAll,
  newWebhookSetup,
  type Setup,
} from './rules'
import { day, minute, trackOk } from './waits'

/** KWIK-2550 C22: `GET /v1/message-events` (docs/MESSAGE_EVENTS.md, "Read them again"). */

beforeEach(async () => {
  await clearRuns()
  await env.DB.batch(
    ['message_events', 'message_event_log', 'message_event_urls'].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const url = 'https://app.example.com/message-events'

async function setUrl(setup: Setup) {
  const path = `/api/products/${setup.productId}/message-events`
  const body = { url, secret: 'events_secret_0123456789' }
  const put = await call('PUT', path, { session: setup.session, body })
  expect(put.status).toBe(200)
  setup.receiver.received.length = 0
}

const get = (setup: Setup, query: Record<string, string>, key = setup.key) =>
  call('GET', `/v1/message-events?${new URLSearchParams(query)}`, {
    headers: { authorization: `Bearer ${key}` },
  })

type Page = {
  events: { id: string; type: string; at: string }[]
  next_after: string
  more: boolean
}

async function page(setup: Setup, query: Record<string, string>) {
  const response = await get(setup, query)
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as Page
}

/** One event stored now, as any part of Catalyst stores it. */
const store = (setup: Setup, id: string, more: object = {}) =>
  insertRow('message_events', {
    id,
    product_id: setup.productId,
    type: 'sent',
    at: Date.now(),
    delivery_id: 'dlv_1',
    rule_id: 'rule_1',
    event_id: 'e_1',
    user_id: 'u_1',
    due_at: Date.now(),
    ...more,
  })

const ids = ({ events }: Page) => events.map((event) => event.id)
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

it('lists what was posted, as it was posted, with subscriptions and held out people', async () => {
  const setup = await newFlowSetup()
  await setUrl(setup)
  await createRuleOk(setup, {
    name: 'Hello',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  const flow = await liveFlow(
    setup,
    flowOf([message('s1', setup.channelId)], { holdout_percent: 50 }),
  )
  let out = 'u_0'
  for (let i = 1; !(await isHeldOut(flow.id, out, 50)); i++) out = `u_${i}`
  await trackOk(setup, { event: 'signed_up', user_id: 'u_a' })
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: out,
    event_id: 'cart:1',
  })
  await pump(setup)
  const base = `/api/products/${setup.productId}/users/u_a/suppressions/email`
  const stop = await call('POST', base, { session: setup.session })
  expect(stop.status).toBeLessThan(300)

  setup.receiver.received.length = 0
  await queueMessageEvents(setup.env, Date.now() + minute)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + minute })
  await consumeSends(setup.sends.take(), setup.env)
  vi.useRealTimers()
  const posted = setup.receiver.received
    .filter((request) => request.url === url)
    .map((request) => JSON.parse(request.body) as Page['events'][number])
  // Posted, so nothing of them is left to post; and still to be listed.
  expect((await productRows(setup.productId)).message_events ?? []).toEqual([])
  const { events, more } = await page(setup, { since: ago(minute) })
  expect(more).toBe(false)
  const byId = (list: Page['events']) =>
    [...list].sort((a, b) => a.id.localeCompare(b.id))
  expect(byId(events)).toEqual(byId(posted))
  expect(events.map((event) => event.type).sort()).toEqual([
    'message.sent',
    'message.skipped',
    'subscription.unsubscribed',
  ])
  expect(events.find((event) => event.type === 'message.skipped')).toEqual({
    id: expect.stringMatching(/^mev_[0-9a-f]{32}$/),
    type: 'message.skipped',
    at: expect.stringMatching(/Z$/),
    product_id: setup.productId,
    delivery_id: null,
    rule: null,
    flow: { id: flow.id, name: 'Cart reminder' },
    step_id: null,
    event_id: 'cart:1',
    user_id: out,
    transactional: false,
    provider_message_id: null,
    reason: 'holdout',
  })
})

it('pages to the end while new ones arrive, one that happened long ago among them, and misses none', async () => {
  const setup = await newWebhookSetup()
  await setUrl(setup)
  const since = ago(minute)
  for (const id of ['a', 'b', 'c']) await store(setup, id)
  const first = await page(setup, { since, limit: '2' })
  expect(ids(first)).toEqual(['a', 'b'])
  expect(first.more).toBe(true)

  // Happened before all of them, and is stored only now.
  await store(setup, 'late', { at: Date.now() - 3 * 60 * minute })
  const second = await page(setup, { after: first.next_after, limit: '2' })
  expect(ids(second)).toEqual(['c', 'late'])
  expect(second.more).toBe(false)

  // At the end the same place is asked again, and has what came since.
  const third = await page(setup, { after: second.next_after })
  expect(third).toEqual({
    events: [],
    next_after: second.next_after,
    more: false,
  })
  // Also when the newest rows went with their person meanwhile, and in the same millisecond.
  await env.DB.prepare("DELETE FROM message_event_log WHERE id = 'late'").run()
  await Promise.all(['d', 'e'].map((id) => store(setup, id)))
  const last = await page(setup, { after: third.next_after })
  expect(ids(last).sort()).toEqual(['d', 'e'])

  // A clock of the database that went back does not put a new one before the cursor.
  await env.DB.prepare(
    "UPDATE message_event_log SET stored_at = stored_at + 60000 WHERE id = 'e'",
  ).run()
  const ahead = await page(setup, { after: last.next_after })
  await store(setup, 'f')
  expect(ids(await page(setup, { after: ahead.next_after }))).toEqual(['f'])

  // Nothing yet: the answer has a place to go on from, too.
  const other = await newWebhookSetup()
  await setUrl(other)
  const empty = await page(other, { since: ago(minute) })
  expect(empty.events).toEqual([])
  await store(other, 'g')
  expect(ids(await page(other, { after: empty.next_after }))).toEqual(['g'])
})

it('lists 7 days back, and not on day 8', async () => {
  const setup = await newWebhookSetup()
  await setUrl(setup)
  for (const id of ['old', 'edge', 'new']) await store(setup, id)
  const age = (id: string, ms: number) =>
    env.DB.prepare(
      'UPDATE message_event_log SET stored_at = stored_at - ?2 WHERE id = ?1',
    )
      .bind(id, ms)
      .run()
  await age('old', 7 * day + minute)
  await age('edge', 7 * day - minute)
  // Before the night's prune took it as well.
  const all = { since: ago(30 * day) }
  expect(ids(await page(setup, all))).toEqual(['edge', 'new'])
  await prune(setup.env, Date.now())
  const kept = (await productRows(setup.productId)).message_event_log ?? []
  expect(kept.map((row) => row.id)).toEqual(['edge', 'new'])
  await prune(setup.env, Date.now() + 8 * day)
  expect(ids(await page(setup, all))).toEqual([])
})

it('answers only a full key, for its own product, and says what is wrong with the call', async () => {
  const setup = await newWebhookSetup()
  const refused = async (query: Record<string, string>, key?: string) => {
    const response = await get(setup, query, key)
    const { error } = (await response.json()) as { error: { code: string } }
    return `${response.status} ${error.code}`
  }
  const since = ago(minute)
  expect(await refused({ since })).toBe('409 message_events_off')
  await setUrl(setup)
  await store(setup, 'mine')

  const made = await call('POST', `/api/products/${setup.productId}/keys`, {
    session: setup.session,
    body: { name: 'App', scope: 'ingest' },
  })
  const { secret } = (await made.json()) as { secret: string }
  expect(await refused({ since }, secret)).toBe('403 key_scope')
  expect(await refused({})).toBe('400 invalid_query')
  expect(await refused({ since, after: '1.1' })).toBe('400 invalid_query')
  for (const bad of ['yesterday', '2026-12-19', '1766131200000']) {
    expect(await refused({ since: bad })).toBe('400 invalid_since')
  }
  for (const bad of ['', '5', "1.1' OR 1", '1.x']) {
    expect(await refused({ after: bad })).toBe('400 invalid_after')
  }
  for (const limit of ['0', '101', '2.5', '-1']) {
    expect(await refused({ since, limit })).toBe('400 invalid_limit')
  }

  const other = await newWebhookSetup()
  await setUrl(other)
  expect(ids(await page(other, { since }))).toEqual([])
  expect(ids(await page(setup, { since }))).toEqual(['mine'])
})

it('a deleted person and a removed URL leave nothing to list', async () => {
  const setup = await newWebhookSetup()
  await setUrl(setup)
  const about = (user_ids: string[]) => ({
    type: 'unsubscribed',
    delivery_id: '',
    rule_id: '',
    event_id: '',
    user_id: user_ids.length === 1 ? user_ids[0] : '',
    body: JSON.stringify({ medium: 'sms', user_ids, address: null }),
  })
  await store(setup, 'of_1')
  await store(setup, 'of_2', { user_id: 'u_2' })
  await store(setup, 'both', about(['u_1', 'u_2']))
  await store(setup, 'alone', about(['u_1']))
  const gone = await call('DELETE', '/v1/users/u_1', {
    headers: { authorization: `Bearer ${setup.key}` },
  })
  expect(gone.status).toBe(200)
  const left = await page(setup, { since: ago(minute) })
  expect(ids(left)).toEqual(['of_2', 'both'])
  expect(JSON.stringify(left)).not.toContain('u_1')

  const path = `/api/products/${setup.productId}/message-events`
  await call('DELETE', path, { session: setup.session })
  expect((await productRows(setup.productId)).message_event_log ?? []).toEqual(
    [],
  )
})

it('without a URL nothing is kept', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  expect((await productRows(setup.productId)).message_event_log ?? []).toEqual(
    [],
  )
})
