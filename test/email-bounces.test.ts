import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emailResend } from '../src/worker/channels/email-resend'
import { reachOn } from '../src/worker/reach'
import { call } from './api'
import { channelsPath } from './channels'
import { flowOf } from './flows'
import { addMessages, statusOf } from './home'
import { track } from './ingest'
import { mcpFor } from './mcp'
import { resendConfig } from './provider'
import { insertRow, productRows } from './retention'
import { consumeSends, drainAll, rulesPath } from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  newEmailSetup,
  suppressionRows,
  v1,
} from './unsubscribe'

/** KWIK-2548: what Resend reports about an email (docs/CHANNELS.md), and what a bounce or a complaint stops (docs/UNSUBSCRIBE.md). */

afterEach(() => {
  vi.unstubAllGlobals()
})

const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
const now = Math.floor(Date.now() / 1000) * 1000
const ada = 'ada@example.com'

type World = EmailSetup & { ruleId: string }

/** A product with the signing secret saved, a live rule, and the person `u1`. */
async function newWorld({
  signing = true,
  transactional = false,
} = {}): Promise<World> {
  const setup = await newEmailSetup()
  if (transactional) setup.env.PREVIEW_FEATURES = 'transactional'
  if (signing) {
    const saved = await call(
      'PATCH',
      channelsPath(setup.productId, setup.channelId),
      {
        session: setup.session,
        body: { config: { ...resendConfig, signing_secret: secret } },
      },
    )
    expect(saved.status, await saved.clone().text()).toBe(200)
  }
  const rule = await newRule(setup, 'hello', transactional)
  await identifyOk(setup, 'u1', { email: 'Ada@Example.com' })
  setup.provider.requests.length = 0
  return { ...setup, ruleId: rule.id }
}

async function newRule(
  setup: EmailSetup,
  event: string,
  transactional = false,
) {
  const response = await call('POST', rulesPath(setup.productId), {
    session: setup.session,
    env: setup.env,
    body: {
      name: 'Welcome',
      event_name: event,
      channel_id: setup.channelId,
      message: { subject: 'Hi', html: '<p>Hi</p>' },
      ...(transactional ? { transactional } : {}),
    },
  })
  expect(response.status, await response.clone().text()).toBe(201)
  return ((await response.json()) as { rule: { id: string } }).rule
}

/** One email to the user, which Resend accepts under this id. */
async function send(world: World, id: string, user_id = 'u1') {
  world.provider.on('/emails', { status: 200, body: { id } })
  await track(world, { event: 'hello', user_id })
  await drainAll(world)
}

const bounce = (type: string, subType = 'General') => ({
  bounce: { type, subType, message: 'No such mailbox.' },
})

const report = (type: string, id: string, more: object = {}, at = now) => ({
  type,
  created_at: new Date(at).toISOString(),
  data: { email_id: id, to: [ada], ...more },
})

async function sign(id: string, seconds: string, body: string, by = secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(atob(by.replace('whsec_', '')), (c) => c.charCodeAt(0)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const bytes = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${id}.${seconds}.${body}`),
  )
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(bytes)))}`
}

/** What Resend posts, signed now; `queued` receipts are then applied. */
async function deliver(
  world: World,
  payload: unknown,
  { ageMs = 0, by = secret }: { ageMs?: number; by?: string } = {},
): Promise<number> {
  const body = JSON.stringify(payload)
  const seconds = String(Math.floor((Date.now() - ageMs) / 1000))
  const response = await call('POST', `/v1/callbacks/${world.channelId}`, {
    env: world.env,
    headers: {
      'content-type': 'application/json',
      'svix-id': 'msg_1',
      'svix-timestamp': seconds,
      'svix-signature': await sign('msg_1', seconds, body, by),
    },
    body: payload,
  })
  const queued = world.sends.take()
  if (queued.length > 0) await consumeSends(queued, world.env)
  return response.status
}

const rowsOf = async (world: World, table: string) =>
  (await productRows(world.productId))[table] ?? []

/** `status reason` of each message, by the id Resend gave it or `-`. */
async function messages(world: World) {
  const rows = await rowsOf(world, 'deliveries')
  return Object.fromEntries(
    rows.map((row) => [
      row.provider_message_id ?? '-',
      [row.status, row.reason, row.delivered_at === null ? '' : 'delivered']
        .filter(Boolean)
        .join(' '),
    ]),
  )
}

const person = async (world: World, userId = 'u1') =>
  (await (
    await call('GET', `/api/products/${world.productId}/users/${userId}`, {
      session: world.session,
      env: world.env,
    })
  ).json()) as {
    unsubscribed: { source: string; reach: string; by_address: boolean }[]
    bounced: { medium: string; address: string; reason: string }[]
  }

const allow = (world: World) =>
  call('DELETE', `/api/products/${world.productId}/users/u1/bounces/email`, {
    session: world.session,
  })

describe('reports', () => {
  it("reads the signature of the provider's own example", async () => {
    const body = '{"test": 2432232314}'
    const receive = (at: number, signature: string, text = body) =>
      emailResend.callback?.receive({
        method: 'POST',
        url: new URL('https://catalyst.test/'),
        headers: new Headers({
          'svix-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
          'svix-timestamp': '1614265330',
          'svix-signature': signature,
        }),
        body: text,
        config: { signing_secret: secret },
        token: '',
        peers: [],
        now: at,
      })
    const good = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
    const at = 1614265330_000
    const status = async (...args: Parameters<typeof receive>) =>
      (await receive(...args))?.status
    expect(await status(at, good)).toBe(200)
    expect(await status(at, `v1,AAAA v2,x ${good}`)).toBe(200)
    expect(await status(at + 299_000, good)).toBe(200)
    expect(await status(at + 301_000, good)).toBe(403)
    expect(await status(at - 301_000, good)).toBe(403)
    expect(await status(at, good, '{"test": 1}')).toBe(403)
    expect(await status(at, good.replace('v1', 'v2'))).toBe(403)
    expect(await status(at, 'v1,%%%')).toBe(403)
    expect(await status(at, '')).toBe(403)
  })

  it('refuses another secret, an old report, and every report before the secret is saved', async () => {
    const world = await newWorld()
    await send(world, 'm1')
    const bad = report('email.bounced', 'm1', bounce('Permanent'))
    const other = `whsec_${btoa('another key')}`
    expect(await deliver(world, bad, { by: other })).toBe(403)
    expect(await deliver(world, bad, { ageMs: 6 * 60_000 })).toBe(403)
    const off = await newWorld({ signing: false })
    await send(off, 'm1')
    expect(await deliver(off, bad)).toBe(403)
    for (const one of [world, off]) {
      expect(await messages(one)).toEqual({ m1: 'sent' })
      expect(await rowsOf(one, 'bounced_addresses')).toEqual([])
    }
  })

  it('shows a delivery, and records no open or click', async () => {
    const world = await newWorld()
    await send(world, 'm1')
    for (const type of ['email.opened', 'email.clicked', 'email.sent']) {
      expect(await deliver(world, report(type, 'm1'))).toBe(200)
    }
    expect(await messages(world)).toEqual({ m1: 'sent' })
    expect(await deliver(world, report('email.delivered', 'm1'))).toBe(200)
    expect(await messages(world)).toEqual({ m1: 'sent delivered' })
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({ delivered_at: now, read_at: null })
  })

  it('ignores a message it does not know', async () => {
    const world = await newWorld()
    await send(world, 'm1')
    await deliver(world, report('email.bounced', 'x', bounce('Permanent')))
    await deliver(world, report('email.complained', 'x'))
    await send(world, 'm2')
    expect(await messages(world)).toEqual({ m1: 'sent', m2: 'sent' })
  })
})

describe('a permanent bounce', () => {
  const permanent = (id: string, at = now) =>
    report('email.bounced', id, bounce('Permanent'), at)

  it('fails the message and stops the address, transactional emails too', async () => {
    const world = await newWorld({ transactional: true })
    await send(world, 'm1')
    await newRule(world, 'offer')
    // Somebody else with the same address.
    await identifyOk(world, 'u2', { email: ada })
    await deliver(world, permanent('m1'))
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({
      status: 'failed',
      reason: 'bounced',
      last_error: 'No such mailbox.',
      bounced_at: now,
    })

    const calls = world.provider.requests.length
    await track(world, { event: 'offer', user_id: 'u1' })
    await track(world, { event: 'hello', user_id: 'u2' })
    await drainAll(world)
    expect(world.provider.requests).toHaveLength(calls)
    const later = (await rowsOf(world, 'deliveries')).slice(1)
    expect(later.map((one) => `${one.status} ${one.reason}`)).toEqual([
      'skipped address_bounced',
      'skipped address_bounced',
    ])
    expect((await person(world)).bounced).toMatchObject([
      { medium: 'email', address: ada, reason: 'No such mailbox.' },
    ])

    const test = await call(
      'POST',
      `${channelsPath(world.productId, world.channelId)}/test`,
      {
        session: world.session,
        body: { to: ada, message: { subject: 'Hi', html: 'Hi' } },
      },
    )
    expect(test.status).toBe(409)
    expect(world.provider.requests).toHaveLength(calls)
  })

  it.each([
    ['delivered after bounced', ['bounced', 'delivered']],
    ['bounced after delivered', ['delivered', 'bounced']],
    ['bounced twice', ['bounced', 'bounced']],
  ])('ends as bounced: %s', async (_, order) => {
    const world = await newWorld()
    await send(world, 'm1')
    for (const what of order) {
      await deliver(
        world,
        what === 'bounced' ? permanent('m1') : report('email.delivered', 'm1'),
      )
    }
    expect(await messages(world)).toEqual({ m1: 'failed bounced' })
    expect(await rowsOf(world, 'bounced_addresses')).toHaveLength(1)
  })

  it("counts an address on the provider's own list as bounced", async () => {
    const world = await newWorld()
    await send(world, 'm1')
    await deliver(
      world,
      report('email.suppressed', 'm1', {
        suppressed: { message: 'On the list.', type: 'OnAccount' },
      }),
    )
    expect(await messages(world)).toEqual({ m1: 'failed bounced' })
    expect((await person(world)).bounced).toHaveLength(1)
  })

  it('is not taken back by subscribing again, only by a person who allows it', async () => {
    const world = await newWorld()
    await send(world, 'm1')
    await send(world, 'm2')
    await deliver(world, permanent('m1'))
    const user = { user_id: 'u1', medium: 'email' }
    await v1(world, 'unsubscribe', user)
    await v1(world, 'resubscribe', user)
    await v1(world, 'resubscribe', { addresses: [ada], medium: 'email' })
    await call(
      'DELETE',
      `/api/products/${world.productId}/users/u1/suppressions/email`,
      { session: world.session },
    )
    await send(world, 'm3')
    expect(emailsSent(world.provider)).toHaveLength(2)

    expect((await allow(world)).status).toBe(200)
    await allow(world)
    expect((await person(world)).bounced).toEqual([])
    const changes = await rowsOf(world, 'changes')
    expect(changes.filter((row) => row.action === 'allowed')).toHaveLength(1)
    await send(world, 'm4')
    expect(emailsSent(world.provider)).toHaveLength(3)

    // The same report again, and a late one about an earlier message.
    await deliver(world, permanent('m1'))
    await deliver(world, permanent('m2'))
    expect((await person(world)).bounced).toEqual([])
    expect(await messages(world)).toMatchObject({ m2: 'failed bounced' })
    // It bounces again.
    await deliver(world, permanent('m4', Date.now()))
    expect((await person(world)).bounced).toHaveLength(1)
  })

  it('leaves a new address alone', async () => {
    const world = await newWorld()
    await send(world, 'm1')
    await identifyOk(world, 'u1', { email: 'new@example.com' })
    await deliver(world, permanent('m1'))
    expect((await person(world)).bounced).toEqual([])
    await send(world, 'm2')
    expect(emailsSent(world.provider)).toHaveLength(2)
    await identifyOk(world, 'u1', { email: ada })
    await send(world, 'm3')
    expect(emailsSent(world.provider)).toHaveLength(2)
  })
})

it.each(['Transient', 'Temporary', 'Undetermined', undefined])(
  'a bounce of the type %s is shown and stops nothing',
  async (type) => {
    const world = await newWorld()
    await send(world, 'm1')
    const temporary = report('email.bounced', 'm1', bounce(type as string))
    await deliver(world, temporary)
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({
      status: 'sent',
      bounced_at: now,
      last_error: 'No such mailbox.',
    })
    await send(world, 'm2')
    expect(await messages(world)).toEqual({ m1: 'sent', m2: 'sent' })
    await deliver(world, report('email.delivered', 'm1'))
    expect(await messages(world)).toMatchObject({ m1: 'sent delivered' })
  },
)

describe('a complaint', () => {
  it('stops everything on email for the address, until the person subscribes again', async () => {
    const world = await newWorld({ transactional: true })
    await send(world, 'm1')
    const complaint = report('email.complained', 'm1')
    await deliver(world, complaint)
    expect((await person(world)).unsubscribed).toMatchObject([
      { source: 'complaint', reach: 'everything', by_address: true },
    ])
    expect(await suppressionRows(world.productId)).toEqual([])
    // Not taken back by the product's server for the address.
    await v1(world, 'resubscribe', { addresses: [ada], medium: 'email' })
    await send(world, 'm2')
    expect(emailsSent(world.provider)).toHaveLength(1)

    await v1(world, 'resubscribe', { user_id: 'u1', medium: 'email' })
    await deliver(world, complaint)
    await send(world, 'm3')
    expect(emailsSent(world.provider)).toHaveLength(2)
  })

  it('goes on stopping everything when somebody chooses "No marketing" on the page', async () => {
    const world = await newWorld({ transactional: true })
    const page = (method: string, userId: string, query = '') =>
      call(
        method,
        `/api/products/${world.productId}/users/${userId}/suppressions/email${query}`,
        { session: world.session, env: world.env },
      )
    await identifyOk(world, 'u2', { email: ada })
    await send(world, 'm1')
    // Chosen before the complaint, by somebody else with the address.
    expect((await page('POST', 'u2', '?reach=marketing')).status).toBe(200)
    await deliver(world, report('email.complained', 'm1'))
    const calls = world.provider.requests.length
    for (const userId of ['u1', 'u2']) {
      const before = await rowsOf(world, 'changes')
      const refused = await page('POST', userId, '?reach=marketing')
      expect(refused.status).toBe(409)
      expect(await refused.text()).toContain('marked a message as spam')
      expect(await rowsOf(world, 'changes')).toEqual(before)
      await send(world, 'm2', userId)
      expect((await person(world, userId)).unsubscribed).toMatchObject([
        { source: 'complaint', reach: 'everything' },
      ])
    }
    // A choice stored in the same moment as the complaint does not win either.
    await env.DB.prepare(
      'UPDATE suppressions SET chosen_at = ? WHERE product_id = ?',
    )
      .bind(now + 60_000, world.productId)
      .run()
    await send(world, 'm3', 'u2')
    expect((await person(world, 'u2')).unsubscribed).toMatchObject([
      { source: 'complaint', reach: 'everything' },
    ])
    expect(world.provider.requests).toHaveLength(calls)

    // The page's own way back, and then the narrower choice.
    expect((await page('DELETE', 'u1')).status).toBe(200)
    expect((await page('POST', 'u1', '?reach=marketing')).status).toBe(200)
    await send(world, 'm4')
    expect(world.provider.requests).toHaveLength(calls + 1)
  })

  it('widens an unsubscribe from marketing', async () => {
    const world = await newWorld({ transactional: true })
    await send(world, 'm1')
    await v1(world, 'unsubscribe', { addresses: [ada], medium: 'email' })
    await deliver(world, report('email.complained', 'm1'))
    expect(await rowsOf(world, 'address_suppressions')).toMatchObject([
      { reach: 'everything', source: 'complaint' },
    ])
  })
})

describe('events to the product', () => {
  async function told(world: World) {
    const rows = await rowsOf(world, 'message_events')
    await env.DB.prepare('DELETE FROM message_events WHERE product_id = ?')
      .bind(world.productId)
      .run()
    return rows
      .filter((row) => row.body !== null)
      .map((row) => ({ type: row.type, ...JSON.parse(String(row.body)) }))
  }

  async function withUrl() {
    const world = await newWorld()
    await insertRow('message_event_urls', {
      product_id: world.productId,
      url: 'https://app.example.com/events',
      secret: 'sealed',
      created_at: now,
      updated_at: now,
    })
    await identifyOk(world, 'u2', { email: ada })
    await send(world, 'm1')
    await send(world, 'm2')
    await told(world)
    return world
  }

  it.each([
    ['bounce', 'email.bounced', bounce('Permanent')],
    ['complaint', 'email.complained', {}],
  ])('tells a %s once', async (source, type, more) => {
    const world = await withUrl()
    await deliver(world, report(type, 'm1', more))
    await deliver(world, report(type, 'm1', more))
    await deliver(world, report(type, 'm2', more))
    const events = await told(world)
    expect(events).toEqual([
      {
        type: 'unsubscribed',
        medium: 'email',
        reach: 'everything',
        source,
        user_ids: ['u1', 'u2'],
        address: ada,
      },
    ])
  })

  it('says that a message bounced, and that an address nobody has any more did', async () => {
    const world = await withUrl()
    for (const user of ['u1', 'u2']) {
      await identifyOk(world, user, { email: `${user}@example.com` })
    }
    await deliver(world, report('email.bounced', 'm1', bounce('Permanent')))
    expect(await rowsOf(world, 'message_events')).toMatchObject([
      { type: 'unsubscribed' },
      { type: 'failed', reason: 'bounced' },
    ])
    expect(await told(world)).toMatchObject([{ user_ids: [], address: ada }])
  })

  it('says "subscribed again" only when messages really go again', async () => {
    const world = await withUrl()
    await deliver(world, report('email.bounced', 'm1', bounce('Permanent')))
    await told(world)
    const page = `/api/products/${world.productId}/users/u1/suppressions/email`
    await call('POST', page, { session: world.session })
    await told(world)
    await call('DELETE', page, { session: world.session })
    expect(await told(world)).toEqual([])
    await v1(world, 'unsubscribe', { user_id: 'u2', medium: 'email' })
    await allow(world)
    expect(await told(world)).toMatchObject([
      { type: 'resubscribed', source: 'dashboard', user_ids: ['u1'] },
    ])
  })
})

it('an agent asks to allow an address again, and a person approves it', async () => {
  const world = await newWorld()
  await send(world, 'm1')
  const mcp = await mcpFor(world, 'build')
  const input = { user_id: 'u1', medium: 'email' }
  const allowIt = { ...input, bounced_address: true }
  expect((await mcp.tool('resubscribe_person', allowIt)).json.status).toBe(
    'done',
  )
  await deliver(world, report('email.bounced', 'm1', bounce('Permanent')))

  const seen = await mcp.tool('get_person', { user_id: 'u1' })
  expect(seen.json.bounced).toMatchObject([{ medium: 'email' }])
  // Without saying so, nothing is asked and the bounce stays.
  const plain = await mcp.tool('resubscribe_person', input)
  expect(plain.json).toMatchObject({
    status: 'done',
    next_step: expect.stringContaining('bounced_address'),
  })

  const { json } = await mcp.tool('resubscribe_person', allowIt)
  expect(json.status).toBe('needs_approval')
  expect((await person(world)).bounced).toHaveLength(1)
  const approve = `/api/products/${world.productId}/approvals/${json.approval_id}/approve`
  const approved = await call('POST', approve, { session: world.session })
  expect(approved.status).toBe(200)
  expect((await person(world)).bounced).toEqual([])
})

it('an approval to allow an address is void once it bounced again', async () => {
  const world = await newWorld()
  await send(world, 'm1')
  await send(world, 'm2')
  await deliver(world, report('email.bounced', 'm1', bounce('Permanent')))
  const mcp = await mcpFor(world, 'build')
  const { json } = await mcp.tool('resubscribe_person', {
    user_id: 'u1',
    medium: 'email',
    bounced_address: true,
  })
  await allow(world)
  await new Promise((resolve) => setTimeout(resolve, 5))
  await deliver(
    world,
    report('email.bounced', 'm2', bounce('Permanent'), Date.now()),
  )
  const approve = `/api/products/${world.productId}/approvals/${json.approval_id}/approve`
  const refused = await call('POST', approve, { session: world.session })
  expect(refused.status).toBe(409)
  expect((await person(world)).bounced).toHaveLength(1)
})

it.each([
  [17, 3, true],
  [18, 2, false],
  [16, 3, false],
])(
  'Home, with %i sent and %i bounced in 24 hours: %s',
  async (sent, bounced, isTold) => {
    const world = await newWorld()
    await track(world, { event: 'hello', user_id: 'nobody' })
    await drainAll(world)
    await env.DB.prepare('DELETE FROM deliveries WHERE product_id = ?')
      .bind(world.productId)
      .run()
    const of = { ruleId: world.ruleId, channelId: world.channelId }
    await addMessages(world, { ...of, status: 'sent' }, sent)
    for (let n = 0; n < bounced; n++) {
      // Every provider has its own words for it: they count together.
      const detail = `No such mailbox ${n}.`
      await addMessages(
        world,
        { ...of, status: 'failed', reason: 'bounced', detail },
        1,
      )
    }
    const { problems } = await statusOf(world)
    expect(problems.map((one) => one.code)).toEqual(
      isTold ? ['messages_stopped'] : [],
    )
    if (isTold) {
      expect(problems[0]?.text).toContain('3 of 20 messages failed')
      expect(problems[0]?.text).toContain('bounced')
    }
  },
)

it('without the secret nothing changes: same messages, skips and reasons', async () => {
  const world = await newWorld({ signing: false })
  await send(world, 'm1')
  await v1(world, 'unsubscribe', { user_id: 'u1', medium: 'email' })
  await send(world, 'm2')
  await identifyOk(world, 'u2', { first_name: 'Bo' })
  await send(world, 'm3', 'u2')
  const rows = await rowsOf(world, 'deliveries')
  expect(
    rows.map((row) => [row.user_id, row.status, row.reason, row.last_error]),
  ).toEqual([
    ['u1', 'sent', null, null],
    ['u1', 'skipped', 'unsubscribed', 'email'],
    ['u2', 'skipped', 'no_address', 'email'],
  ])
  expect(emailsSent(world.provider)).toHaveLength(1)
})

it('Test of a rule, and a flow that asks whether the person can be reached, know of the bounce', async () => {
  const world = await newWorld()
  await send(world, 'm1')
  const [event] = await rowsOf(world, 'events')
  const stops = async () => {
    const response = await call(
      'POST',
      `${rulesPath(world.productId, world.ruleId)}/test`,
      { session: world.session, body: { event_id: event?.event_id } },
    )
    const { stops } = (await response.json()) as { stops: { code: string }[] }
    return stops.map((stop) => stop.code)
  }
  const who = { productId: world.productId, userId: 'u1' }
  const reach = () => reachOn(world.env, who, { email: ada }, 'email')
  expect(await stops()).toEqual([])
  expect(await reach()).toMatchObject({ marketing: 'reachable' })
  await deliver(world, report('email.bounced', 'm1', bounce('Permanent')))
  expect(await stops()).toEqual(['address_bounced'])
  expect(await reach()).toEqual({
    marketing: 'bounced',
    transactional: 'bounced',
  })
})

it('a flow can ask about a delivery only once reports come, and never whether an email was read', async () => {
  const world = await newWorld()
  const ask = async (op: string) => {
    const flows = `/api/products/${world.productId}/flows`
    const as = {
      session: world.session,
      env: { ...world.env, PREVIEW_FEATURES: 'flows,message_conditions' },
    }
    const draft = flowOf([
      {
        id: 'first',
        type: 'message',
        channel_id: world.channelId,
        message: { subject: 'Hi', html: '<p>Hi</p>' },
      },
      { id: 'w', type: 'wait', seconds: 3600 },
      {
        id: 'ask',
        type: 'condition',
        all: [{ message: 'first', op }],
        yes: [{ id: 'a', type: 'end' }],
        no: [],
      },
    ])
    const made = await call('POST', flows, {
      ...as,
      body: { name: op, draft },
    })
    const { flow } = (await made.json()) as { flow: { id: string } }
    const checked = await call('GET', `${flows}/${flow.id}/check`, as)
    const { problems: found } = (await checked.json()) as {
      problems: { message: string }[]
    }
    return found.map((one) => one.message).join()
  }
  expect(await ask('delivered')).toMatch(/has not reported a delivery/)
  expect(await ask('sent')).not.toMatch(/report/)
  await send(world, 'm1')
  await deliver(world, report('email.delivered', 'm1'))
  expect(await ask('not_delivered')).not.toMatch(/report/)
  expect(await ask('read')).toMatch(/does not report .* was read/)
})
