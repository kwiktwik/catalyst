import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { limits } from '../src/worker/limits'
import { call } from './api'
import { watchedDb } from './flows'
import {
  consumeSends,
  createRuleOk,
  deliveryRows,
  drainEvents,
  newWebhookSetup,
  type Setup,
} from './rules'
import { clearDeliveries, trackOk } from './waits'

/** A batch of `catalyst-sends` goes out side by side (docs/RULES.md, "A batch of sends"). */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

type Answer = number | 'hang' | Promise<unknown>

/**
 * The provider, with an answer per user: a status, `hang` until the sender
 * gives up, or a `200` once the promise resolves. `started` and `ended` are the
 * users in order, `most` is how many requests were open at once.
 */
function provider(answerFor: (user: string) => Answer) {
  const seen = {
    started: [] as string[],
    ended: [] as string[],
    open: 0,
    most: 0,
  }
  vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
    const user = (JSON.parse(init.body as string) as { user: { id: string } })
      .user.id
    seen.started.push(user)
    seen.open++
    seen.most = Math.max(seen.most, seen.open)
    try {
      const answer = answerFor(user)
      if (answer === 'hang') {
        await new Promise((_, reject) => {
          const { signal } = init
          signal?.addEventListener('abort', () => reject(signal.reason))
        })
      }
      // Long enough for the others to start.
      if (typeof answer === 'number') await scheduler.wait(20)
      else await answer
      return new Response('answer', {
        status: typeof answer === 'number' ? answer : 200,
      })
    } finally {
      seen.open--
      seen.ended.push(user)
    }
  })
  return seen
}

/** The send timeout, short enough for a test. */
function quickTimeout() {
  const real = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(100))
}

const ten = Array.from({ length: 10 }, (_, index) => `u_${index}`)

/** One queued message for each of `users`, in this order. */
async function queued(users: string[]): Promise<[Setup, unknown[]]> {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  for (const user_id of users) {
    await trackOk(setup, { event: 'signed_up', user_id })
  }
  const sends = await drainEvents(setup)
  expect(sends).toHaveLength(users.length)
  return [setup, sends]
}

/** `u_1 sent`, `u_2 skipped frequency_cap`, sorted. */
const ends = async (setup: Setup) =>
  (await deliveryRows(setup.productId))
    .map((row) => [row.user_id, row.status, row.reason].filter(Boolean))
    .map((words) => words.join(' '))
    .sort()

it('a call that hangs does not hold up the other nine', async () => {
  const [setup, sends] = await queued(ten)
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const seen = provider((user) => (user === 'u_0' ? held : 200))
  const batch = consumeSends(sends, setup.env)
  // All the others are done while the first is still open.
  await vi.waitFor(() => expect(seen.ended).toHaveLength(9), 5000)
  expect(seen.ended).not.toContain('u_0')
  release()
  const result = await batch
  expect(result.explicitAcks).toHaveLength(10)
  expect([...seen.started].sort()).toEqual(ten)
  expect(seen.most).toBe(limits.sendsAtOnce)
  // A Worker may have 6 connections waiting for an answer.
  expect(seen.most).toBeLessThan(6)
  expect(await ends(setup)).toEqual(ten.map((user) => `${user} sent`))
})

it('each message has its own end: a timeout, "too many requests", a refusal, a database error', async () => {
  quickTimeout()
  const [setup, sends] = await queued(ten)
  const answers: Record<string, Answer> = { u_1: 'hang', u_2: 429, u_3: 400 }
  const seen = provider((user) => answers[user] ?? 200)
  let claims = 0
  const failing = watchedDb(setup.env, (run, sql) => {
    if (sql.includes(`status = 'sending', attempts`) && ++claims === 1) {
      throw new Error('D1 is away.')
    }
    return run()
  })
  const result = await consumeSends(sends, failing)
  expect(result.retryMessages).toHaveLength(1)
  expect(result.explicitAcks).toHaveLength(9)
  const rows = await deliveryRows(setup.productId)
  const byStatus = (status: string) =>
    rows.filter((row) => row.status === status).map((row) => row.user_id)
  expect(byStatus('scheduled').sort()).toEqual(['u_1', 'u_2'])
  expect(byStatus('failed')).toEqual(['u_3'])
  expect(byStatus('sent')).toHaveLength(6)
  expect(byStatus('queued')).toHaveLength(1)
  expect(new Set(seen.started).size).toBe(9)
  expect(seen.started).toHaveLength(9)

  // The one that was not claimed goes out when the queue brings it again.
  await consumeSends(sends, setup.env)
  expect(seen.started).toHaveLength(10)
})

it('a batch where all ten time out: one attempt each, never more at once than the limit', async () => {
  quickTimeout()
  const [setup, sends] = await queued(ten)
  const seen = provider(() => 'hang')
  const result = await consumeSends(sends, setup.env)
  expect(result.explicitAcks).toHaveLength(10)
  expect([...seen.started].sort()).toEqual(ten)
  expect(seen.most).toBe(limits.sendsAtOnce)
  for (const row of await deliveryRows(setup.productId)) {
    expect(row).toMatchObject({ status: 'scheduled', attempts: 1 })
    expect(row.last_error).toContain('did not answer within 10 seconds')
  }
})

it('the same delivery twice in a batch, and in two batches at the same time, goes out once', async () => {
  const [setup, sends] = await queued(['u_0', 'u_1', 'u_2'])
  const seen = provider(() => 200)
  const twice = [...sends, ...sends]
  const results = await Promise.all([
    consumeSends(twice, setup.env),
    consumeSends(twice, setup.env),
  ])
  for (const result of results) expect(result.explicitAcks).toHaveLength(6)
  expect([...seen.started].sort()).toEqual(['u_0', 'u_1', 'u_2'])
})

it.each([
  ['in one batch', false],
  ['in two batches at the same time', true],
])(
  'two messages for the last place under the cap, %s: one goes out',
  async (_, apart) => {
    const [setup, sends] = await queued(['u_0', 'u_0', 'u_1'])
    const path = `/api/products/${setup.productId}/message-caps/webhook`
    const cap = { session: setup.session, body: { messages: 1, days: 7 } }
    expect((await call('PUT', path, cap)).status).toBe(200)
    const seen = provider(() => 200)
    const batches = apart ? [sends.slice(0, 1), sends.slice(1)] : [sends]
    await Promise.all(batches.map((one) => consumeSends(one, setup.env)))
    expect([...seen.started].sort()).toEqual(['u_0', 'u_1'])
    expect(await ends(setup)).toEqual([
      'u_0 sent',
      'u_0 skipped frequency_cap',
      'u_1 sent',
    ])
  },
)

it('two messages of one person keep their order: the second waits for the first', async () => {
  const [setup, sends] = await queued(['u_0', 'u_0', 'u_1'])
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const seen = provider((user) => (user === 'u_0' ? held : 200))
  const batch = consumeSends(sends, setup.env)
  await vi.waitFor(() => expect(seen.ended).toEqual(['u_1']), 5000)
  // Time for the second to start, if it were let.
  await scheduler.wait(100)
  expect([...seen.started].sort()).toEqual(['u_0', 'u_1'])
  release()
  await batch
  const [first, second] = sends as { id: string }[]
  const rows = await deliveryRows(setup.productId)
  const sentAt = (id?: string) => rows.find((row) => row.id === id)?.sent_at
  expect(sentAt(first?.id)).toBeLessThan(sentAt(second?.id) ?? 0)
})

it('when nobody can be told apart, the batch goes out one at a time', async () => {
  const [setup, sends] = await queued(['u_0', 'u_0', 'u_1'])
  const seen = provider(() => 200)
  const failing = watchedDb(setup.env, (run, sql) => {
    if (sql.startsWith('SELECT id, product_id, user_id')) {
      throw new Error('D1 is away.')
    }
    return run()
  })
  const result = await consumeSends(sends, failing)
  expect(result.explicitAcks).toHaveLength(3)
  expect(seen.started).toEqual(['u_0', 'u_0', 'u_1'])
  expect(seen.most).toBe(1)
})

it('a receipt in the batch is written before the sends', async () => {
  const [setup, sends] = await queued(['u_0', 'u_1'])
  const order: string[] = []
  const watched = watchedDb(setup.env, (run, sql) => {
    if (sql.includes('delivered_at = min')) order.push('receipt')
    if (sql.includes(`status = 'sending', attempts`)) order.push('send')
    return run()
  })
  provider(() => 200)
  const receipts = {
    type: 'receipts',
    product_id: setup.productId,
    receipts: [{ id: 'other', status: 'delivered', at: Date.now() }],
  }
  await consumeSends([...sends, receipts], watched)
  expect(order).toEqual(['receipt', 'send', 'send'])
})
