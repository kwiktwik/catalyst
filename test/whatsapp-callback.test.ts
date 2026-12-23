import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { channelsPath } from './channels'
import {
  callback,
  change,
  config,
  newWhatsApp,
  seconds,
  type WhatsApp,
} from './graph'
import { track } from './ingest'
import { consumeSends, createRuleOk, deliveryRows, drainAll } from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

const phone = '+91 98000-00000'
const waId = '919800000000'

async function withRule(values?: Record<string, unknown>) {
  const setup = await newWhatsApp(values)
  await createRuleOk(setup, {
    event_name: 'hello',
    channel_id: setup.channelId,
    message: {
      template_name: 'order_shipped',
      language: 'en_US',
      body_params: ['a', 'b'],
    },
  })
  return setup
}

async function send(setup: WhatsApp, to = phone) {
  await track(setup, { event: 'hello', user_id: 'u1', traits: { phone: to } })
  await drainAll(setup)
}

async function statuses(setup: WhatsApp) {
  return (await deliveryRows(setup.productId)).map((row) => row.status).sort()
}

const reply = (text: string, at: number, extra = {}) =>
  change({
    messages: [
      {
        from: waId,
        id: 'wamid.in',
        timestamp: seconds(at),
        type: 'text',
        text: { body: text },
        ...extra,
      },
    ],
  })

const status = (name: string, at: number, extra = {}) =>
  change({
    statuses: [
      { id: 'wamid.1', status: name, timestamp: seconds(at), ...extra },
    ],
  })

/** The request, then the receipts it queued. */
async function deliver(setup: WhatsApp, payload: unknown) {
  const response = await callback(setup, payload)
  expect(response.status).toBe(200)
  const queued = setup.sends.take()
  if (queued.length > 0) await consumeSends(queued, setup.env)
}

it("answers Meta's handshake with the token the screen shows, and refuses another", async () => {
  const setup = await newWhatsApp()
  const info = (await (
    await call(
      'GET',
      `${channelsPath(setup.productId, setup.channelId)}/callback`,
      { session: setup.session },
    )
  ).json()) as {
    url: string
    token: string
    missing: string | null
    last_received_at: string | null
  }
  expect(new URL(info.url).pathname).toBe(`/v1/callbacks/${setup.channelId}`)
  expect(info).toMatchObject({ missing: null, last_received_at: null })
  const shake = (token: string) =>
    call(
      'GET',
      `/v1/callbacks/${setup.channelId}?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${token}`,
    )
  const good = await shake(info.token)
  expect(good.status).toBe(200)
  expect(await good.text()).toBe('1158201444')
  expect((await shake('wrong')).status).toBe(403)
})

it('stores nothing from a request with a wrong signature, no app secret, or an unknown channel', async () => {
  const setup = await withRule()
  expect(
    (await callback(setup, reply('STOP', Date.now()), 'other')).status,
  ).toBe(403)
  const unsigned = await call('POST', `/v1/callbacks/${setup.channelId}`, {
    body: reply('STOP', Date.now()),
  })
  expect(unsigned.status).toBe(403)
  const unknown = await callback(
    { ...setup, channelId: 'ch_none' },
    reply('STOP', Date.now()),
  )
  expect(unknown.status).toBe(404)
  const { app_secret: _, ...withoutSecret } = config
  const open = await newWhatsApp(withoutSecret)
  expect((await callback(open, reply('STOP', Date.now()), 'any')).status).toBe(
    403,
  )
  const { results } = await env.DB.prepare(
    'SELECT * FROM address_opt_outs WHERE product_id IN (?, ?)',
  )
    .bind(setup.productId, open.productId)
    .all()
  expect(results).toEqual([])
})

it('records delivered and read in any order, and a late failure does not undo them', async () => {
  const setup = await withRule()
  await send(setup)
  const at = Math.floor(Date.now() / 1000) * 1000
  await deliver(setup, status('read', at - 1000))
  await deliver(setup, status('delivered', at - 5000))
  await deliver(setup, status('failed', at))
  const [row] = (await deliveryRows(setup.productId)) as unknown as {
    status: string
    delivered_at: number
    read_at: number
  }[]
  expect(row).toMatchObject({
    status: 'sent',
    delivered_at: at - 5000,
    read_at: at - 1000,
  })
})

it("turns a message that never arrived to failed with Meta's reason", async () => {
  const setup = await withRule()
  await send(setup)
  await deliver(
    setup,
    status('failed', Date.now(), {
      errors: [
        {
          code: 131026,
          title: 'Message undeliverable',
          message: 'Message undeliverable',
          error_data: { details: 'Not a WhatsApp number.' },
        },
      ],
    }),
  )
  expect((await deliveryRows(setup.productId))[0]).toMatchObject({
    status: 'failed',
    reason: 'Message undeliverable',
    last_error: 'Not a WhatsApp number.',
  })
})

it('STOP skips the next message, an older STOP after START does not, and START sends again', async () => {
  const setup = await withRule()
  const now = Date.now()
  await deliver(setup, reply(' Stop! ', now - 60_000))
  await send(setup)
  expect(setup.graph.sends).toHaveLength(0)
  expect((await deliveryRows(setup.productId))[0]).toMatchObject({
    status: 'skipped',
    reason: 'unsubscribed',
  })
  await deliver(setup, reply('start', now - 30_000))
  await deliver(setup, reply('STOP', now - 60_000))
  await send(setup)
  expect(await statuses(setup)).toEqual(['sent', 'skipped'])
})

it('reads the opt-out button and own stop words; an ordinary reply changes nothing', async () => {
  const setup = await withRule({ ...config, stop_words: ['band karo'] })
  await deliver(setup, reply('please stop by tomorrow', Date.now()))
  await send(setup)
  expect(await statuses(setup)).toEqual(['sent'])
  await deliver(setup, reply('Band karo.', Date.now()))
  await send(setup)
  expect(await statuses(setup)).toEqual(['sent', 'skipped'])

  const button = await withRule()
  await deliver(
    button,
    reply('', Date.now(), {
      type: 'button',
      button: { text: 'Stop promotions', payload: 'x' },
    }),
  )
  await send(button)
  expect(await statuses(button)).toEqual(['skipped'])
})

it('finds the person when Meta spells the number another way, or hides it', async () => {
  const setup = await withRule()
  setup.graph.waId = '551187654321'
  await send(setup, '+55 11 98765-4321')
  await deliver(setup, reply('STOP', Date.now(), { from: '551187654321' }))
  await send(setup, '+55 11 98765-4321')
  expect(await statuses(setup)).toEqual(['sent', 'skipped'])

  const hidden = await withRule()
  await send(hidden)
  await deliver(
    hidden,
    reply('STOP', Date.now(), {
      from: undefined,
      context: { id: 'wamid.1' },
    }),
  )
  await send(hidden)
  expect(await statuses(hidden)).toEqual(['sent', 'skipped'])
})

it("ignores a STOP to a number that is not this product's, and keeps products apart", async () => {
  const setup = await withRule()
  const other = await withRule()
  const foreign = change(
    {
      messages: [
        {
          from: waId,
          timestamp: seconds(Date.now()),
          type: 'text',
          text: { body: 'STOP' },
        },
      ],
    },
    '555',
  )
  await deliver(setup, foreign)
  await send(setup)
  expect(await statuses(setup)).toEqual(['sent'])
  await deliver(setup, reply('STOP', Date.now()))
  await send(other)
  expect(await statuses(other)).toEqual(['sent'])
})

it('shows the opt-out on the user and allows messages again', async () => {
  const setup = await withRule()
  await send(setup)
  await deliver(setup, reply('STOP', Date.now() - 5000))
  const path = `/api/products/${setup.productId}/users/u1/opt-outs`
  const list = async () =>
    (await call('GET', path, { session: setup.session })).json()
  expect(await list()).toMatchObject({
    opt_outs: [{ medium: 'whatsapp', label: 'WhatsApp', address: phone }],
  })
  const allowed = await call('DELETE', `${path}/whatsapp`, {
    session: setup.session,
  })
  expect(allowed.status).toBe(200)
  expect(await list()).toEqual({ opt_outs: [] })
  await send(setup)
  expect(await statuses(setup)).toEqual(['sent', 'sent'])
})
