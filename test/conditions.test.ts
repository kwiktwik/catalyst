import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Condition, conditionHolds } from '../src/worker/pipeline/match'
import { track } from './ingest'
import { createRuleOk, deliveryRows, drainAll, newWebhookSetup } from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

const input = {
  properties: {
    plan: 'pro',
    count: 5,
    paid: true,
    note: 'hello world',
    tags: ['vip', 'beta', 7],
    empty: null,
    cart: { total: 1200 },
  },
  traits: { city: 'Pune', age: 30 },
}

type Case = [string, Condition, boolean]

// The expected answers come from the op table in KWIK-1725 and docs/RULES.md, not from match.ts.
const cases: Case[] = [
  // eq: exact for strings, numbers and booleans; 1 is not "1".
  ['eq string true', { path: 'properties.plan', op: 'eq', value: 'pro' }, true],
  [
    'eq string false',
    { path: 'properties.plan', op: 'eq', value: 'free' },
    false,
  ],
  ['eq number true', { path: 'properties.count', op: 'eq', value: 5 }, true],
  [
    'eq number is not its string',
    { path: 'properties.count', op: 'eq', value: '5' },
    false,
  ],
  ['eq boolean true', { path: 'properties.paid', op: 'eq', value: true }, true],
  [
    'eq boolean false',
    { path: 'properties.paid', op: 'eq', value: false },
    false,
  ],
  [
    'eq nested true',
    { path: 'properties.cart.total', op: 'eq', value: 1200 },
    true,
  ],
  ['eq trait true', { path: 'traits.city', op: 'eq', value: 'Pune' }, true],
  ['eq missing', { path: 'properties.nope', op: 'eq', value: 'pro' }, false],
  // neq
  ['neq true', { path: 'properties.plan', op: 'neq', value: 'free' }, true],
  ['neq false', { path: 'properties.plan', op: 'neq', value: 'pro' }, false],
  [
    'neq number vs string true',
    { path: 'properties.count', op: 'neq', value: '5' },
    true,
  ],
  ['neq missing', { path: 'properties.nope', op: 'neq', value: 'pro' }, true],
  // gt, gte, lt, lte: numbers only
  ['gt true', { path: 'properties.count', op: 'gt', value: 4 }, true],
  [
    'gt equal is false',
    { path: 'properties.count', op: 'gt', value: 5 },
    false,
  ],
  [
    'gt on a string is false',
    { path: 'properties.plan', op: 'gt', value: 1 },
    false,
  ],
  ['gt missing', { path: 'properties.nope', op: 'gt', value: 1 }, false],
  ['gte true', { path: 'properties.count', op: 'gte', value: 5 }, true],
  ['gte false', { path: 'properties.count', op: 'gte', value: 6 }, false],
  [
    'gte on a boolean is false',
    { path: 'properties.paid', op: 'gte', value: 0 },
    false,
  ],
  ['gte missing', { path: 'properties.nope', op: 'gte', value: 0 }, false],
  ['lt true', { path: 'traits.age', op: 'lt', value: 31 }, true],
  ['lt false', { path: 'traits.age', op: 'lt', value: 30 }, false],
  [
    'lt on null is false',
    { path: 'properties.empty', op: 'lt', value: 1 },
    false,
  ],
  ['lt missing', { path: 'traits.nope', op: 'lt', value: 100 }, false],
  ['lte true', { path: 'properties.cart.total', op: 'lte', value: 1200 }, true],
  [
    'lte false',
    { path: 'properties.cart.total', op: 'lte', value: 1199 },
    false,
  ],
  [
    'lte on an array is false',
    { path: 'properties.tags', op: 'lte', value: 10 },
    false,
  ],
  ['lte missing', { path: 'properties.cart.nope', op: 'lte', value: 1 }, false],
  // contains: substring of a string, member of an array
  [
    'contains substring true',
    { path: 'properties.note', op: 'contains', value: 'world' },
    true,
  ],
  [
    'contains substring false',
    { path: 'properties.note', op: 'contains', value: 'moon' },
    false,
  ],
  [
    'contains member true',
    { path: 'properties.tags', op: 'contains', value: 'beta' },
    true,
  ],
  [
    'contains number member true',
    { path: 'properties.tags', op: 'contains', value: 7 },
    true,
  ],
  [
    'contains member false',
    { path: 'properties.tags', op: 'contains', value: 'be' },
    false,
  ],
  [
    'contains on a number is false',
    { path: 'properties.count', op: 'contains', value: '5' },
    false,
  ],
  [
    'contains missing',
    { path: 'properties.nope', op: 'contains', value: 'a' },
    false,
  ],
  // exists: present and not null; not_exists: its opposite
  ['exists true', { path: 'properties.plan', op: 'exists' }, true],
  ['exists false for null', { path: 'properties.empty', op: 'exists' }, false],
  ['exists missing', { path: 'properties.nope', op: 'exists' }, false],
  [
    'not_exists true for null',
    { path: 'properties.empty', op: 'not_exists' },
    true,
  ],
  ['not_exists false', { path: 'properties.plan', op: 'not_exists' }, false],
  ['not_exists missing', { path: 'traits.nope', op: 'not_exists' }, true],
]

describe('T3: each op', () => {
  it.each(cases)('%s', (_name, condition, expected) => {
    expect(conditionHolds(condition, input)).toBe(expected)
  })

  it('has a true and a false case and a missing-path case for every op', () => {
    const ops = [
      'eq',
      'neq',
      'gt',
      'gte',
      'lt',
      'lte',
      'contains',
      'exists',
      'not_exists',
    ]
    for (const op of ops) {
      const mine = cases.filter(([, condition]) => condition.op === op)
      expect(
        mine.some(([, , expected]) => expected),
        op,
      ).toBe(true)
      expect(
        mine.some(([, , expected]) => !expected),
        op,
      ).toBe(true)
      expect(
        mine.some(([name]) => name.endsWith('missing')),
        op,
      ).toBe(true)
    }
  })
})

it('T3: a two-condition rule makes no delivery when one fails, and one when both hold', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'cart_updated',
    channel_id: setup.channelId,
    conditions: [
      { path: 'properties.cart_value', op: 'gte', value: 1000 },
      { path: 'properties.currency', op: 'eq', value: 'INR' },
    ],
    message: { text: 'Your cart is waiting' },
  })

  await track(setup, {
    event: 'cart_updated',
    user_id: 'u_small',
    properties: { cart_value: 10, currency: 'INR' },
  })
  await track(setup, {
    event: 'cart_updated',
    user_id: 'u_usd',
    properties: { cart_value: 5000, currency: 'USD' },
  })
  await drainAll(setup)
  expect(await deliveryRows(setup.productId)).toHaveLength(0)
  expect(setup.receiver.received).toHaveLength(0)

  await track(setup, {
    event: 'cart_updated',
    user_id: 'u_big',
    properties: { cart_value: 5000, currency: 'INR' },
  })
  await drainAll(setup)
  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => [row.user_id, row.status])).toEqual([
    ['u_big', 'sent'],
  ])
  expect(setup.receiver.received).toHaveLength(1)
})

it('T3: a traits. condition is met by traits sent on the same event', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    conditions: [{ path: 'traits.plan', op: 'eq', value: 'pro' }],
    message: { text: 'Welcome, pro' },
  })

  // A user with no profile before: the trait arrives on this event only.
  await track(setup, {
    event: 'signed_up',
    user_id: 'u_pro',
    traits: { plan: 'pro' },
  })
  // The same event without the trait.
  await track(setup, { event: 'signed_up', user_id: 'u_plain' })
  await drainAll(setup)

  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => [row.user_id, row.status])).toEqual([
    ['u_pro', 'sent'],
  ])
  expect(setup.receiver.received).toHaveLength(1)
})
