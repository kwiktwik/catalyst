import { afterEach, expect, it, vi } from 'vitest'
import { deleteUser } from '../src/worker/user-data'
import {
  callback,
  change,
  config,
  newWhatsApp,
  seconds,
  type WhatsApp,
} from './graph'
import { track } from './ingest'
import { productRows } from './retention'
import { consumeSends, createRuleOk, deliveryRows, drainAll } from './rules'
import { suppressionRows } from './unsubscribe'

/** KWIK-2545 C15: stops and resumes a person sets inside WhatsApp, and Meta's refusal of a send because of one. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const waId = '919800000000'
const now = Math.floor(Date.now() / 1000) * 1000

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

async function send(setup: WhatsApp, user_id = 'u1') {
  await track(setup, {
    event: 'hello',
    user_id,
    traits: { phone: '+91 98000-00000' },
  })
  await drainAll(setup)
}

/** What Meta posts for the field `user_preferences`: the time is a number there. */
const preference = (
  value: 'stop' | 'resume',
  at: number,
  more: object = {},
  numberId?: string,
) =>
  change(
    {
      user_preferences: [
        {
          wa_id: waId,
          user_id: 'IN.1234567890',
          detail: `User requested to ${value} marketing messages`,
          category: 'marketing_messages',
          value,
          timestamp: at / 1000,
          ...more,
        },
      ],
    },
    numberId,
    'user_preferences',
  )

const status = (code: number, at: number, more: object = {}) =>
  change({
    statuses: [
      {
        id: 'wamid.1',
        status: 'failed',
        timestamp: seconds(at),
        recipient_id: waId,
        errors: [{ code, title: 'Unable to deliver the message.' }],
        ...more,
      },
    ],
  })

async function deliver(setup: WhatsApp, payload: unknown) {
  expect((await callback(setup, payload)).status).toBe(200)
  const queued = setup.sends.take()
  if (queued.length > 0) await consumeSends(queued, setup.env)
}

const stopped = async (setup: WhatsApp) =>
  (await suppressionRows(setup.productId)).map(
    (row) => `${row.user_id} ${row.source} ${(row.created_at - now) / 1000}`,
  )

it('a stop inside WhatsApp unsubscribes the person, and a resume lets messages through again', async () => {
  const setup = await withRule()
  await send(setup)
  await deliver(setup, preference('stop', now - 60_000))
  expect(await stopped(setup)).toEqual(['u1 provider -60'])
  await send(setup)
  expect(setup.graph.sends).toHaveLength(1)
  await deliver(setup, preference('resume', now - 30_000))
  expect(await stopped(setup)).toEqual([])
  await send(setup)
  expect(setup.graph.sends).toHaveLength(2)
})

it.each<[string, ['stop' | 'resume', number][], string[]]>([
  [
    'a stop that arrives after the resume that followed it',
    [
      ['resume', -30],
      ['stop', -60],
    ],
    [],
  ],
  [
    'a resume that arrives after the stop that followed it',
    [
      ['stop', -30],
      ['resume', -60],
    ],
    ['u1 provider -30'],
  ],
  [
    'an old resume that comes again does not hide a newer stop',
    [
      ['resume', -30],
      ['resume', -90],
      ['stop', -60],
      ['stop', -10],
    ],
    ['u1 provider -10'],
  ],
])('out of order: %s', async (_, updates, left) => {
  const setup = await withRule()
  await send(setup)
  for (const [value, at] of updates) {
    await deliver(setup, preference(value, now + at * 1000))
  }
  expect(await stopped(setup)).toEqual(left)
})

it.each<[string, ReturnType<typeof change>]>([
  ['another number', preference('stop', now, {}, '555')],
  ['another category', preference('stop', now, { category: 'utility' })],
  ['a hidden number', preference('stop', now, { wa_id: undefined })],
])('a stop for %s changes nothing', async (_, payload) => {
  const setup = await withRule()
  await send(setup)
  await deliver(setup, payload)
  expect(await stopped(setup)).toEqual([])
})

it("Meta's later answer that the person stopped marketing fails the message and unsubscribes them", async () => {
  const setup = await withRule()
  await send(setup)
  await send(setup, 'same_number')
  await deliver(setup, status(131026, now - 20_000))
  expect(await stopped(setup)).toEqual([])
  await deliver(setup, status(131050, now - 10_000))
  expect(await stopped(setup)).toEqual([
    'same_number provider -10',
    'u1 provider -10',
  ])
  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'sent'])

  // Not for a message of another system on the number, and not over a later resume.
  const other = await withRule()
  await send(other)
  await deliver(other, status(131050, now, { id: 'wamid.other' }))
  await deliver(other, preference('resume', now - 5_000))
  await deliver(other, status(131050, now - 10_000))
  expect(await stopped(other)).toEqual([])
})

it('the same answer at once does it too, only where delivery updates are on', async () => {
  const refuse = async (values?: Record<string, unknown>) => {
    const setup = await withRule(values)
    setup.graph.sendErrors['/messages'] = {
      status: 400,
      code: 131050,
      message: 'Unable to deliver the message.',
    }
    await send(setup)
    expect(await deliveryRows(setup.productId)).toMatchObject([
      { status: 'failed', reason: 'Unable to deliver the message.' },
    ])
    return (await suppressionRows(setup.productId)).map((row) => row.source)
  }
  expect(await refuse()).toEqual(['provider'])
  const { app_secret: _, ...withoutSecret } = config
  expect(await refuse(withoutSecret)).toEqual([])
})

it('deleting the user forgets when they resumed', async () => {
  const setup = await withRule()
  await send(setup)
  await deliver(setup, preference('resume', now))
  const resumes = async () =>
    (await productRows(setup.productId)).provider_resumes
  expect(await resumes()).toHaveLength(1)
  await deleteUser(setup.env, setup.productId, 'u1', null)
  expect(await resumes()).toEqual([])
})
