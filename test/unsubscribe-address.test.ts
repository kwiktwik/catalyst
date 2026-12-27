import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { fakeCalls } from './fixtures/fake-channel'
import { productRows } from './retention'
import { createRuleOk, deliveryRows, drainAll } from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  linkOf,
  newEmailSetup,
  pathOf,
  postForm,
  suppressionRows,
  v1,
} from './unsubscribe'
import { clearDeliveries, trackOk } from './waits'

/** `/v1/unsubscribe` and `/v1/resubscribe` with `addresses` (docs/UNSUBSCRIBE.md). */

beforeEach(async () => {
  await clearDeliveries()
  fakeCalls.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function addressRows(productId: string) {
  const { results } = await env.DB.prepare(
    'SELECT medium, address FROM address_suppressions WHERE product_id = ? ORDER BY address',
  )
    .bind(productId)
    .all<{ medium: string; address: string }>()
  return results
}

function emailRule(setup: EmailSetup) {
  return createRuleOk(setup, {
    name: 'Email',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { subject: 'Hello', html: '<p>Hello</p>' },
  })
}

/** Tracks one event of the user and answers what became of its message. */
async function sendTo(setup: EmailSetup, userId: string) {
  const eventId = await trackOk(setup, { event: 'signed_up', user_id: userId })
  await drainAll(setup)
  const rows = await deliveryRows(setup.productId)
  return rows.find((row) => row.event_id === eventId)
}

async function listed(setup: EmailSetup, userId: string) {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/users/${userId}`,
    { session: setup.session },
  )
  const { unsubscribed } = (await response.json()) as {
    unsubscribed: Record<string, unknown>[]
  }
  return unsubscribed
}

const skipped = { status: 'skipped', reason: 'unsubscribed' }

it('skips every user with the address, also one who comes later and one who spells it another way, until it is resubscribed', async () => {
  const setup = await newEmailSetup()
  await emailRule(setup)
  const answer = await v1(setup, 'unsubscribe', {
    medium: 'email',
    addresses: ['Asha@Example.com'],
  })
  expect(answer.status).toBe(200)
  expect(await answer.json()).toEqual({
    ok: true,
    medium: 'email',
    addresses: 1,
    invalid: [],
  })

  await identifyOk(setup, 'u_1', { email: ' asha@example.com' })
  await identifyOk(setup, 'u_2', { email: 'ASHA@example.com' })
  await identifyOk(setup, 'u_3', { email: 'ravi@example.com' })
  expect(await sendTo(setup, 'u_1')).toMatchObject(skipped)
  expect(await sendTo(setup, 'u_2')).toMatchObject(skipped)
  expect(await sendTo(setup, 'u_3')).toMatchObject({ status: 'sent' })
  expect(await listed(setup, 'u_1')).toMatchObject([
    { medium: 'email', source: 'api', by_address: true },
  ])
  const timeline = await call(
    'GET',
    `/api/products/${setup.productId}/users/u_1/timeline`,
    { session: setup.session },
  )
  expect(await timeline.json()).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ type: 'unsubscribe', medium: 'email' }),
    ]),
  })

  const back = await v1(setup, 'resubscribe', {
    medium: 'email',
    addresses: ['asha@EXAMPLE.com'],
  })
  expect(back.status).toBe(200)
  expect(await sendTo(setup, 'u_1')).toMatchObject({ status: 'sent' })
  expect(emailsSent(setup.provider)).toHaveLength(2)
})

it('keeps a person’s own unsubscribe when only the address is resubscribed', async () => {
  const setup = await newEmailSetup()
  await emailRule(setup)
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  await v1(setup, 'unsubscribe', { medium: 'email', user_id: 'u_1' })
  const addresses = ['asha@example.com']
  await v1(setup, 'unsubscribe', { medium: 'email', addresses })
  await v1(setup, 'resubscribe', { medium: 'email', addresses })
  expect(await sendTo(setup, 'u_1')).toMatchObject(skipped)
})

it('every way a person has back also undoes the unsubscribe of their address', async () => {
  const setup = await newEmailSetup()
  await emailRule(setup)
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  await sendTo(setup, 'u_1')
  const path = pathOf(linkOf(emailsSent(setup.provider)[0]))
  const stop = () =>
    v1(setup, 'unsubscribe', {
      medium: 'email',
      addresses: ['asha@example.com'],
    })
  const ways: [string, () => Promise<Response>][] = [
    ['link', () => postForm(`${path}/resubscribe`)],
    [
      'api',
      () => v1(setup, 'resubscribe', { medium: 'email', user_id: 'u_1' }),
    ],
    [
      'switch',
      () =>
        call(
          'DELETE',
          `/api/products/${setup.productId}/users/u_1/suppressions/email`,
          { session: setup.session },
        ),
    ],
  ]
  for (const [name, back] of ways) {
    await stop()
    expect(await (await call('GET', path)).text(), name).toContain(
      'Subscribe again',
    )
    expect((await back()).status, name).toBe(200)
    expect(await addressRows(setup.productId), name).toEqual([])
  }
  // The log has the one a person made, also when only the address had a row.
  const { changes = [] } = await productRows(setup.productId)
  expect(changes.filter((row) => row.action === 'resubscribed')).toHaveLength(1)
  expect(await sendTo(setup, 'u_1')).toMatchObject({ status: 'sent' })
})

it('refuses a test send to the address', async () => {
  const setup = await newEmailSetup()
  await v1(setup, 'unsubscribe', {
    medium: 'email',
    addresses: ['asha@example.com'],
  })
  const response = await call(
    'POST',
    `/api/products/${setup.productId}/channels/${setup.channelId}/test`,
    {
      session: setup.session,
      body: {
        to: 'Asha@example.com',
        message: { subject: 'Hello', html: '<p>Hello</p>' },
      },
    },
  )
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    error: {
      code: 'unsubscribed',
      message:
        'Not sent: this email was unsubscribed from emails. Use another one.',
    },
  })
  expect(emailsSent(setup.provider)).toHaveLength(0)
})

it('takes 1000 addresses in one call, and says which are none', async () => {
  const setup = await newEmailSetup()
  const good = Array.from(
    { length: 998 },
    (_, i) => `someone.with.a.long.address.${i}@example.com`,
  )
  const answer = await v1(setup, 'unsubscribe', {
    medium: 'email',
    addresses: [...good, 'nonsense', good[0]?.toUpperCase()],
  })
  expect(await answer.json()).toEqual({
    ok: true,
    medium: 'email',
    addresses: 998,
    invalid: ['nonsense'],
  })
  expect(await addressRows(setup.productId)).toHaveLength(998)
  expect(await suppressionRows(setup.productId)).toEqual([])
})

it.each([
  [
    '1001 addresses',
    { medium: 'email', addresses: Array(1001).fill('a@b.co') },
  ],
  ['no address at all', { medium: 'email', addresses: ['nonsense'] }],
  ['an empty list', { medium: 'email', addresses: [] }],
  ['both', { medium: 'email', user_id: 'u_1', addresses: ['a@b.co'] }],
  ['neither', { medium: 'email' }],
  ['a medium without addresses', { medium: 'webhook', addresses: ['a@b.co'] }],
])('answers 400 and stores nothing: %s', async (_, body) => {
  const setup = await newEmailSetup()
  expect((await v1(setup, 'unsubscribe', body)).status).toBe(400)
  expect(await addressRows(setup.productId)).toEqual([])
  expect(await suppressionRows(setup.productId)).toEqual([])
})
