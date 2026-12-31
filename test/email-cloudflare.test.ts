import { afterEach, describe, expect, it, vi } from 'vitest'
import { takesMessageOf } from '../src/client/message-move'
import { listChannels as listKinds } from '../src/worker/channels'
import { limits } from '../src/worker/limits'
import { call } from './api'
import { listChannels } from './channels'
import { track } from './ingest'
import {
  cloudflareConfig,
  cloudflareError,
  cloudflareLimits,
  cloudflareSent,
  connect,
  connectOk,
  type ProviderReply,
  resendConfig,
  sendTest,
  startProvider,
} from './provider'
import { cloudflareCases } from './provider-cases'
import { insertRow, productRows } from './retention'
import {
  consumeSends,
  createRuleOk,
  drainAll,
  newSendIngest,
  patchRule,
  rulesPath,
} from './rules'
import { emailsSent, identifyOk, linkOf, pathOf, postForm } from './unsubscribe'

/**
 * KWIK-2553: the `email_cloudflare` kind against a fake Cloudflare API
 * (docs/CHANNELS.md), and what it shares with the first email kind. Nothing
 * here reaches Cloudflare.
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

const base = `https://api.cloudflare.com/client/v4/accounts/${cloudflareConfig.account_id}/email/sending`
const secret = 'a-secret-of-the-customer-0123456789'
const now = Math.floor(Date.now() / 1000) * 1000
const ada = 'ada@example.com'
const message = {
  subject: 'Order {{ event.properties.order_id }}',
  html: '<p>Hi {{ user.traits.name }}</p>',
  text: 'Hi {{ user.traits.name }}',
}

type World = Awaited<ReturnType<typeof newWorld>>

/** A product with a Cloudflare channel, a live rule on `hello`, and the person `u1`. */
async function newWorld({
  updates = true,
  transactional = false,
  config = {},
}: {
  updates?: boolean
  transactional?: boolean
  config?: object
} = {}) {
  const provider = startProvider()
  provider.on('/email/sending/limits', cloudflareLimits)
  provider.on('/email/sending/send', cloudflareSent('m1'))
  provider.on('/domains', { status: 200, body: { object: 'list', data: [] } })
  provider.on('/emails', { status: 200, body: { id: 'resend_1' } })
  const ingest = await newSendIngest()
  if (transactional) ingest.env.PREVIEW_FEATURES = 'transactional'
  const channel = await connectOk(
    ingest.session,
    ingest.productId,
    'email_cloudflare',
    {
      ...cloudflareConfig,
      ...(updates ? { callback_secret: secret } : {}),
      ...config,
    },
  )
  const made = await call('POST', rulesPath(ingest.productId), {
    session: ingest.session,
    env: ingest.env,
    body: {
      name: 'Welcome',
      event_name: 'hello',
      channel_id: channel.id,
      message,
      ...(transactional ? { transactional } : {}),
    },
  })
  expect(made.status, await made.clone().text()).toBe(201)
  const { rule } = (await made.json()) as { rule: { id: string } }
  await identifyOk(ingest, 'u1', { name: 'Ada', email: 'Ada@Example.com' })
  provider.requests.length = 0
  return { ...ingest, provider, channelId: channel.id, ruleId: rule.id }
}

/** One email to the user, which Cloudflare answers like this. */
async function send(world: World, reply: ProviderReply, user_id = 'u1') {
  world.provider.on('/email/sending/send', reply)
  await track(world, {
    event: 'hello',
    user_id,
    properties: { order_id: 'A-1' },
  })
  await drainAll(world)
}

const cloudflareSends = (world: World) =>
  world.provider.requests.filter((one) => one.url === `${base}/send`)

const report = (what: string, id: string, payload: object = {}, at = now) => ({
  type: `cf.email.sending.message.${what}`,
  source: { type: 'email.sending', zoneId: 'z' },
  payload: { messageId: id, recipient: ada, ...payload },
  metadata: {
    accountId: cloudflareConfig.account_id,
    eventTimestamp: new Date(at).toISOString(),
  },
})

/** What the customer's Worker posts: a batch of the queue. */
async function deliver(
  world: World,
  body: unknown,
  authorization: string | null = `Bearer ${secret}`,
) {
  const response = await call('POST', `/v1/callbacks/${world.channelId}`, {
    env: world.env,
    headers: authorization === null ? {} : { authorization },
    body,
  })
  const queued = world.sends.take()
  if (queued.length > 0) await consumeSends(queued, world.env)
  return response.status
}

const rowsOf = async (world: World, table: string) =>
  (await productRows(world.productId))[table] ?? []

const outcomes = async (world: World) =>
  (await rowsOf(world, 'deliveries')).map((row) =>
    [row.status, row.reason, row.delivered_at === null ? '' : 'delivered']
      .filter(Boolean)
      .join(' '),
  )

describe('connect', () => {
  it('asks for the limits of the account with the token, and sends nothing', async () => {
    const provider = startProvider()
    provider.on('/email/sending/limits', cloudflareLimits)
    const ingest = await newSendIngest()
    const response = await connect(
      ingest.session,
      ingest.productId,
      'email_cloudflare',
      { ...cloudflareConfig, callback_secret: secret },
    )
    expect(response.status).toBe(201)
    const shown = await response.text()
    expect(shown).not.toContain(cloudflareConfig.api_token)
    expect(shown).not.toContain(secret)
    expect(
      provider.requests.map((one) => [
        one.method,
        one.url,
        one.headers.get('authorization'),
      ]),
    ).toEqual([
      ['GET', `${base}/limits`, `Bearer ${cloudflareConfig.api_token}`],
    ])
  })

  it.each<[string, object, ProviderReply, string]>([
    [
      'a token without the permission',
      {},
      cloudflareError(403, 0, 'email.sending.error.authentication.forbidden'),
      'Email Sending: Edit',
    ],
    [
      'an error of the Cloudflare API itself',
      {},
      cloudflareError(400, 9109, 'Invalid access token'),
      'Invalid access token',
    ],
    ['no answer', {}, 'network', 'could not be reached'],
    ['a wrong account ID', { account_id: 'a/../b' }, 'network', 'account ID'],
    ['a wrong From', { from: 'hello' }, 'network', 'From'],
    ['a short secret', { callback_secret: 'short' }, 'network', '32'],
  ])('is refused for %s', async (_, config, reply, words) => {
    const provider = startProvider()
    provider.on('/email/sending/limits', reply)
    const ingest = await newSendIngest()
    const response = await connect(
      ingest.session,
      ingest.productId,
      'email_cloudflare',
      { ...cloudflareConfig, ...config },
    )
    expect(response.status).toBe(422)
    expect(await response.text()).toContain(words)
    expect(await listChannels(ingest.session, ingest.productId)).toEqual([])
  })
})

describe('send', () => {
  it('sends the rendered email with the unsubscribe header and footer', async () => {
    const world = await newWorld({
      config: {
        from: '"Shop, Inc." <hello@mail.example.com>',
        reply_to: 'help@example.com',
      },
    })
    await send(world, cloudflareSent('m1'))
    const [request, ...more] = world.provider.requests
    expect(more).toEqual([])
    expect(request?.url).toBe(`${base}/send`)
    expect(request?.json).toEqual({
      from: { name: 'Shop, Inc.', address: 'hello@mail.example.com' },
      to: ['Ada@Example.com'],
      reply_to: 'help@example.com',
      subject: 'Order A-1',
      html: expect.stringMatching(/^<p>Hi Ada<\/p>\n<p .+\/u\/.+/s),
      text: expect.stringMatching(/^Hi Ada\n\n.+\/u\/.+/s),
      headers: {
        'List-Unsubscribe': expect.stringMatching(/^<https:\/\/.+\/u\/.+>$/),
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    })
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({
      status: 'sent',
      attempts: 1,
      provider_message_id: 'm1@mail.example.com',
    })
  })

  it('leaves both off a transactional email', async () => {
    const world = await newWorld({ transactional: true })
    await send(world, cloudflareSent('m1', 'delivered'))
    expect(world.provider.requests.map((one) => one.json)).toEqual([
      {
        from: { name: 'Catalyst Test', address: 'hello@mail.example.com' },
        to: ['Ada@Example.com'],
        subject: 'Order A-1',
        html: '<p>Hi Ada</p>',
        text: 'Hi Ada',
      },
    ])
  })

  it.each(cloudflareCases)(
    'Cloudflare answering $name maps to retryable $retryable, channelBroken $channelBroken',
    { timeout: 20_000 },
    async (c) => {
      const world = await newWorld()
      world.provider.on(
        '/email/sending/send',
        c.reply === 'hang'
          ? 'hang'
          : cloudflareError(c.reply.status, c.reply.code ?? 0, c.reply.message),
      )
      const { result, channel } = await sendTest(
        world.session,
        world.productId,
        world.channelId,
        ada,
        { subject: 'Hi', html: 'Hi' },
      )
      expect(world.provider.requests).toHaveLength(1)
      if (result.ok) throw new Error('expected a failed send')
      expect(result.retryable).toBe(c.retryable)
      expect(result.channelBroken === true).toBe(c.channelBroken)
      expect(`${result.reason}\n${result.detail}`).toContain(c.providerText)
      expect(channel.status).toBe(c.channelBroken ? 'error' : 'ok')
    },
  )

  it('tries again later at the daily limit, and never counts it as sent', async () => {
    const world = await newWorld()
    await send(world, cloudflareError(429, 0, 'email.sending.error.throttled'))
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({
      status: 'scheduled',
      attempts: 1,
      provider_message_id: null,
      last_error: expect.stringContaining('daily limit'),
    })
    expect(row?.due_at).toBeGreaterThan(Date.now())
  })

  it.each<[string, ProviderReply]>([
    ['no answer in time', 'hang'],
    ['a cut connection', 'network'],
    ['a gateway error', { status: 502 }],
  ])('never sends twice after %s', { timeout: 20_000 }, async (_, reply) => {
    const world = await newWorld()
    await send(world, reply)
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({
      status: 'failed',
      reason: 'outcome_unknown',
      may_be_sent: 1,
      last_error: expect.stringContaining('may have gone out'),
    })
    await drainAll(world)
    expect(cloudflareSends(world)).toHaveLength(1)
  })

  it('answers before the wait of the pipeline ends, which would send again', async () => {
    const seen: number[] = []
    const real = AbortSignal.timeout
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      seen.push(ms)
      return real.call(AbortSignal, ms)
    })
    const world = await newWorld()
    seen.length = 0
    await send(world, cloudflareSent('m1'))
    spy.mockRestore()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeLessThan(limits.sendTimeoutMs)
  })

  it.each([true, false])(
    'stops an address that bounced in the answer (delivery updates: %s)',
    async (updates) => {
      const world = await newWorld({ updates })
      await insertRow('message_event_urls', {
        product_id: world.productId,
        url: 'https://app.example.com/events',
        secret: 'sealed',
        created_at: now,
        updated_at: now,
      })
      await send(world, cloudflareSent('m1', 'permanent_bounces'))
      const [row] = await rowsOf(world, 'deliveries')
      expect(row).toMatchObject({
        status: 'failed',
        reason: 'bounced',
        last_error: 'Cloudflare reported a permanent bounce.',
        bounced_at: expect.any(Number),
      })
      const told = await rowsOf(world, 'message_events')
      expect(told.map((one) => one.type).sort()).toEqual([
        'failed',
        'unsubscribed',
      ])
      await send(world, cloudflareSent('m2'))
      expect(cloudflareSends(world)).toHaveLength(1)
      expect(await outcomes(world)).toEqual([
        'failed bounced',
        'skipped address_bounced',
      ])
    },
  )

  it("does not stop an address on Cloudflare's own list", async () => {
    const world = await newWorld()
    await send(world, cloudflareSent('m1', 'suppressed_recipients'))
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('suppression list'),
    })
    expect(await rowsOf(world, 'bounced_addresses')).toEqual([])
  })
})

describe('reports', () => {
  it('refuses a wrong secret, none, and every report before the secret is saved', async () => {
    const world = await newWorld()
    await send(world, cloudflareSent('m1'))
    const bad = [
      report('bounced', '<m1@mail.example.com>', { bounce: { type: 'hard' } }),
    ]
    expect(await deliver(world, bad, 'Bearer another')).toBe(403)
    expect(await deliver(world, bad, secret)).toBe(403)
    expect(await deliver(world, bad, null)).toBe(403)
    expect(await outcomes(world)).toEqual(['sent'])
    const off = await newWorld({ updates: false })
    await send(off, cloudflareSent('m1'))
    expect(await deliver(off, bad)).toBe(403)
    expect(await deliver(off, bad, 'Bearer ')).toBe(403)
    expect(await outcomes(off)).toEqual(['sent'])
  })

  it.each([
    ['one event', report('delivered', 'm1@mail.example.com')],
    ['a text', 'hello'],
  ])('refuses %s, which is no batch', async (_, body) => {
    expect(await deliver(await newWorld(), body)).toBe(400)
  })

  it('reads a batch, with the id in brackets or without, and passes over the rest', async () => {
    const world = await newWorld()
    await send(world, cloudflareSent('m1'))
    await send(world, cloudflareSent('m2'))
    const batch = [
      null,
      'x',
      {},
      report('opened', '<m1@mail.example.com>'),
      report('delivered', ''),
      report('delivered', '<unknown@mail.example.com>'),
      report('delivered', '<m1@mail.example.com>'),
      report('delivered', 'm2@mail.example.com'),
    ]
    expect(await deliver(world, batch)).toBe(200)
    expect(await outcomes(world)).toEqual(['sent delivered', 'sent delivered'])
    const [row] = await rowsOf(world, 'deliveries')
    expect(row).toMatchObject({ delivered_at: now })
  })

  it.each<[string, object, string, string, boolean]>([
    [
      'bounced',
      { bounce: { type: 'hard', reason: '550 No such user.' } },
      'failed bounced',
      '550 No such user.',
      true,
    ],
    [
      'bounced',
      { bounce: { type: 'soft', reason: '452 Mailbox full.' } },
      'failed',
      '452 Mailbox full.',
      false,
    ],
    [
      'deferred',
      { bounce: { type: 'soft', reason: '421 Try later.' } },
      'sent',
      '421 Try later.',
      false,
    ],
    [
      'failed',
      { failure: { reason: 'expired' } },
      'failed',
      'could not deliver the email (expired)',
      false,
    ],
    [
      'rejected',
      { rejection: { reason: 'suppressed', party: 'recipient' } },
      'failed',
      'suppression list',
      false,
    ],
    [
      'rejected',
      { rejection: { reason: 'spam', party: 'sender' } },
      'failed',
      'did not send the email (spam)',
      false,
    ],
  ])('%s %j', async (what, payload, outcome, words, stops) => {
    const world = await newWorld()
    await send(world, cloudflareSent('m1'))
    const batch = [report(what, '<m1@mail.example.com>', payload)]
    // The queue delivers at least once.
    expect(await deliver(world, batch)).toBe(200)
    expect(await deliver(world, batch)).toBe(200)
    const [row] = await rowsOf(world, 'deliveries')
    expect(row?.status).toBe(outcome.split(' ')[0])
    if (outcome.includes(' ')) expect(row?.reason).toBe('bounced')
    expect(`${row?.reason} ${row?.last_error}`).toContain(words)
    expect(await rowsOf(world, 'bounced_addresses')).toHaveLength(stops ? 1 : 0)
    await send(world, cloudflareSent('m2'))
    expect(cloudflareSends(world)).toHaveLength(stops ? 1 : 2)
  })
})

describe('two email kinds', () => {
  /** The same product with a rule on the first email kind too. */
  async function withResend(world: World) {
    const channel = await connectOk(
      world.session,
      world.productId,
      'email_resend',
      resendConfig,
    )
    await createRuleOk(world, {
      event_name: 'offer',
      channel_id: channel.id,
      message: { subject: 'Offer', html: '<p>Offer</p>' },
    })
    return channel
  }

  async function offer(world: World) {
    await track(world, { event: 'offer', user_id: 'u1' })
    await drainAll(world)
  }

  it('one unsubscribe covers both, from the link of either', async () => {
    for (const first of ['cloudflare', 'resend']) {
      const world = await newWorld()
      await withResend(world)
      if (first === 'cloudflare') await send(world, cloudflareSent('m1'))
      else await offer(world)
      const [request, ...more] = [
        ...cloudflareSends(world),
        ...emailsSent(world.provider),
      ]
      expect(more).toEqual([])
      const stopped = await postForm(
        pathOf(linkOf(request)),
        'List-Unsubscribe=One-Click',
      )
      expect(stopped.status).toBe(200)
      await send(world, cloudflareSent('m2'))
      await offer(world)
      expect((await outcomes(world)).slice(1)).toEqual([
        'skipped unsubscribed',
        'skipped unsubscribed',
      ])
    }
  })

  it.each([
    [
      'bounce',
      report('bounced', 'm1@mail.example.com', { bounce: { type: 'hard' } }),
      'skipped address_bounced',
    ],
    [
      'complaint',
      report('complained', 'm1@mail.example.com'),
      'skipped unsubscribed',
    ],
  ])('one %s covers both', async (_, event, outcome) => {
    const world = await newWorld()
    await withResend(world)
    await send(world, cloudflareSent('m1'))
    expect(await deliver(world, [event])).toBe(200)
    await send(world, cloudflareSent('m2'))
    await offer(world)
    expect((await outcomes(world)).slice(1)).toEqual([outcome, outcome])
    expect(cloudflareSends(world)).toHaveLength(1)
    expect(emailsSent(world.provider)).toEqual([])
  })

  it('a rule moved to the other channel keeps its subject and text', async () => {
    const world = await newWorld()
    const other = await withResend(world)
    for (const channel_id of [other.id, world.channelId]) {
      const moved = await patchRule(world, world.ruleId, { channel_id })
      expect(moved.status, await moved.clone().text()).toBe(200)
      expect(await moved.json()).toMatchObject({
        rule: { channel_id, message },
      })
    }
  })

  it('the editors keep the message between the two, and between no other kinds', () => {
    const kinds = listKinds().filter((one) => one.kind !== 'webhook')
    const sides = kinds.map((one) => ({
      medium: one.medium,
      messageFields: one.messageFields,
      templates: one.listTemplates !== undefined,
      kind: one.kind,
    }))
    const pairs = sides.flatMap((from) =>
      sides
        .filter((to) => to !== from && takesMessageOf(from, to))
        .map((to) => `${from.kind} → ${to.kind}`),
    )
    expect(pairs).toEqual([
      'email_resend → email_cloudflare',
      'email_cloudflare → email_resend',
    ])
    expect(takesMessageOf(undefined, sides[0])).toBe(false)
  })
})
