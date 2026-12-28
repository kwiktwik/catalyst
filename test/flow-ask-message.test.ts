import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { advanceRun, dispatch, tick } from '../src/worker/pipeline'
import { deliveryId } from '../src/worker/pipeline/deliveries'
import { call } from './api'
import {
  checkOk,
  createFlowOk,
  end,
  flowMessages,
  flowOf,
  hour,
  message,
  minute,
  newFlowSetup,
  onlyRun,
  pump,
  stepsPassed,
  textsSent,
  tickPump,
  wait,
  watchedDb,
} from './flows'
import { newWhatsApp } from './graph'
import type { Setup } from './rules'
import { identifyOk } from './unsubscribe'
import { connectKind, receivedAt, setDelivery, trackOk } from './waits'

/** KWIK-2547, C8: a condition asks what became of a message, or whether the person can be reached (docs/FLOWS.md). */

afterEach(() => {
  vi.unstubAllGlobals()
})

let setup: Setup
beforeEach(async () => {
  const made = await newFlowSetup()
  setup = {
    ...made,
    env: { ...made.env, PREVIEW_FEATURES: 'flows,message_conditions' },
  }
})

const api = (method: string, path: string, body?: unknown, at = setup.env) =>
  call(method, `/api/products/${setup.productId}/flows${path}`, {
    session: setup.session,
    env: at,
    body,
  })

async function publish(draft: unknown): Promise<string> {
  const made = await api('POST', '', { name: 'Cart reminder', draft })
  expect(made.status, await made.clone().text()).toBe(201)
  const { flow } = (await made.json()) as { flow: { id: string } }
  const live = await api('POST', `/${flow.id}/publish`, {})
  expect(live.status, await live.clone().text()).toBe(200)
  return flow.id
}

const ask = (all: object[], yes: unknown[], no: unknown[] = []) => ({
  id: 'ask',
  type: 'condition',
  all,
  yes,
  no,
})

const first = () => message('first', setup.channelId)
const yes = () => message('yes', setup.channelId)
const no = () => message('no', setup.channelId)

/** Enters `u_1` and handles everything due now. Returns when the event came. */
async function enter(eventId = 'e1') {
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: eventId,
  })
  await pump(setup)
  return receivedAt(setup.productId, eventId)
}

const firstId = async () =>
  deliveryId((await onlyRun(setup.productId)).id, 'first')

const states = {
  waiting: { status: 'scheduled', reason: null, due_at: 9e15 },
  skipped: { status: 'skipped', reason: 'no_address' },
  failed: { status: 'failed', reason: 'refused' },
  unknown: { status: 'failed', reason: 'timeout', may_be_sent: 1 },
  sending: { status: 'sending', lease_until: 9e15 },
  sent: { status: 'sent' },
  delivered: { status: 'sent', delivered_at: 1 },
  read: { status: 'sent', delivered_at: 1, read_at: 2 },
}

it.each([
  ['sent', ['unknown', 'sending', 'sent', 'delivered', 'read']],
  ['delivered', ['delivered', 'read']],
  ['read', ['read']],
])('C8.1: "was %s" and its opposite', async (op, holds) => {
  // A kind that reports what became of a message.
  const made = await newWhatsApp()
  setup = {
    ...setup,
    ...made,
    env: { ...made.env, PREVIEW_FEATURES: 'flows,message_conditions' },
  }
  await identifyOk(setup, 'u_1', { phone: '+91 98000 00000' })
  const first = () => ({
    ...message('first', made.channelId),
    message: {
      template_name: 'order_shipped',
      language: 'en_US',
      body_params: ['a', 'b'],
    },
  })
  await publish(
    flowOf([
      first(),
      wait('w', 3600),
      ask([{ message: 'first', op }], [end('a')], [end('b')]),
    ]),
  )
  await publish(
    flowOf([
      first(),
      wait('w', 3600),
      ask([{ message: 'first', op: `not_${op}` }], [end('c')], [end('d')]),
    ]),
  )
  for (const [name, columns] of Object.entries(states)) {
    await env.DB.batch(
      ['deliveries', 'flow_runs', 'flow_run_steps'].map((table) =>
        env.DB.prepare(`DELETE FROM ${table}`),
      ),
    )
    const t0 = await enter(`e_${name}`)
    const { results } = await env.DB.prepare('SELECT id FROM deliveries').all<{
      id: string
    }>()
    expect(results).toHaveLength(2)
    for (const { id } of results) await setDelivery(id, columns)
    await tick(setup.env, t0 + 2 * hour)
    for (const body of setup.queue.take() as { id: string }[]) {
      await advanceRun(setup.env, body.id, t0 + 2 * hour)
    }
    setup.sends.take()
    const ends = (await stepsPassed(setup.productId)).filter((step) =>
      /^[a-d] /.test(step),
    )
    expect([name, ...ends.sort()]).toEqual(
      holds.includes(name)
        ? [name, 'a done', 'd done']
        : [name, 'b done', 'c done'],
    )
  }
})

const instead = () =>
  flowOf([
    first(),
    wait('w', 3600),
    ask([{ message: 'first', op: 'not_sent' }], [yes()], [no()]),
  ])

/** Every step the messages took, at most one of the two for good. */
async function expectOnly(text: 'yes' | 'no', firstRow: string) {
  expect(await flowMessages(setup.productId)).toEqual(
    [firstRow, `${text} sent`].sort(),
  )
}

it('C8.2: a message that is retried is stopped as replaced, and only the other goes out', async () => {
  await publish(instead())
  setup.receiver.reply(500)
  const t0 = await enter()
  expect(await flowMessages(setup.productId)).toEqual(['first scheduled'])
  await setDelivery(await firstId(), { due_at: t0 + 90 * minute })
  setup.receiver.reply(200)
  setup.receiver.received.length = 0
  await tickPump(setup, t0 + hour + minute)
  await tickPump(setup, t0 + 3 * hour)
  expect(textsSent(setup)).toEqual(['yes'])
  await expectOnly('yes', 'first skipped replaced')
})

it('C8.2: a message that waits for its hours is stopped as replaced', async () => {
  await publish(instead())
  const t0 = await enter()
  setup.receiver.received.length = 0
  await setDelivery(await firstId(), {
    status: 'scheduled',
    attempts: 0,
    sent_at: null,
    due_at: t0 + 2 * hour,
  })
  await tickPump(setup, t0 + hour + minute)
  await tickPump(setup, t0 + 3 * hour)
  expect(textsSent(setup)).toEqual(['yes'])
  await expectOnly('yes', 'first skipped replaced')
})

it('C8.2: with no wait in between the message is stopped before it goes out', async () => {
  await publish(
    flowOf([
      first(),
      ask([{ message: 'first', op: 'not_sent' }], [yes()], [no()]),
    ]),
  )
  await enter()
  expect(textsSent(setup)).toEqual(['yes'])
  await expectOnly('yes', 'first skipped replaced')
})

it('C8.2: on the other side of the question a waiting message is left alone', async () => {
  await publish(
    flowOf([
      first(),
      wait('w', 3600),
      ask(
        [
          { message: 'first', op: 'not_sent' },
          { path: 'traits.plan', op: 'eq', value: 'pro' },
        ],
        [yes()],
      ),
    ]),
  )
  const t0 = await enter()
  await setDelivery(await firstId(), {
    status: 'scheduled',
    due_at: t0 + 2 * hour,
  })
  await tickPump(setup, t0 + hour + minute)
  expect(await flowMessages(setup.productId)).toEqual(['first scheduled'])
})

/** The first message is due in the same minute as the question. */
async function bothDue() {
  await publish(instead())
  const t0 = await enter()
  setup.receiver.received.length = 0
  const now = t0 + hour + minute
  const id = await firstId()
  await setDelivery(id, {
    status: 'queued',
    sent_at: null,
    due_at: now,
    lease_until: 9e15,
  })
  const run = (await onlyRun(setup.productId)).id
  await env.DB.prepare('UPDATE flow_runs SET lease_until = 9e15 WHERE id = ?1')
    .bind(run)
    .run()
  return { now, id, run }
}

it.each([
  [0, ['first', 'no']],
  [1, ['first', 'no']],
  [2, ['first', 'no']],
  [3, ['first', 'no']],
  [4, ['first', 'no']],
  // After the last call of the question: the first message is stopped by then.
  [99, ['yes']],
])(
  'C8.2: the first one is sent before call %i of the question: %j go out',
  async (at, texts) => {
    const { now, id, run } = await bothDue()
    let calls = 0
    const between = watchedDb(setup.env, async (go) => {
      if (calls++ === at) await dispatch(setup.env, id, now)
      return go()
    })
    await advanceRun(between, run, now)
    if (at < 99) expect(calls).toBeGreaterThan(at)
    await dispatch(setup.env, id, now)
    await pump(setup, now)
    expect(textsSent(setup)).toEqual(texts)
  },
)

it('C8.2: a message that is being sent counts as sent', async () => {
  const { now, id, run } = await bothDue()
  const real = globalThis.fetch
  let asked = false
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    if (!asked) {
      asked = true
      await advanceRun(setup.env, run, now)
    }
    return real(...args)
  })
  await dispatch(setup.env, id, now)
  await pump(setup, now)
  expect(textsSent(setup)).toEqual(['first', 'no'])
  await expectOnly('no', 'first sent')
})

it('C8.2: a try that got no answer counts as sent, also after a later refusal', async () => {
  await publish(instead())
  setup.receiver.reply('network')
  const t0 = await enter()
  setup.receiver.reply(400)
  await setDelivery(await firstId(), { due_at: t0 + minute })
  await tickPump(setup, t0 + 2 * minute)
  expect((await flowMessages(setup.productId))[0]).toMatch(/^first failed/)
  setup.receiver.reply(200)
  await tickPump(setup, t0 + hour + minute)
  expect(textsSent(setup).at(-1)).toBe('no')
})

it('C8.2: a try cut off by a crash counts as sent', async () => {
  await publish(instead())
  const t0 = await enter()
  await setDelivery(await firstId(), {
    status: 'sending',
    attempts: 1,
    sent_at: null,
    lease_until: t0,
  })
  // Tried again, and refused: the first try may have reached the person all the same.
  setup.receiver.reply(400)
  await tickPump(setup, t0 + 5 * minute)
  await tickPump(setup, t0 + 10 * minute)
  expect((await flowMessages(setup.productId))[0]).toMatch(/^first failed/)
  setup.receiver.reply(200)
  await tickPump(setup, t0 + hour + 10 * minute)
  expect(textsSent(setup).at(-1)).toBe('no')
})

it('C8: a delivery report after the question does not reopen it', async () => {
  const flow = instead()
  flow.steps[2] = ask(
    [{ message: 'first', op: 'sent' }],
    [wait('w2', 3600), yes()],
    [wait('w3', 3600), no()],
  )
  await publish(flow)
  const t0 = await enter()
  await setDelivery(await firstId(), { status: 'failed', reason: 'refused' })
  await tickPump(setup, t0 + hour + minute)
  // Meta says it was delivered after all.
  await setDelivery(await firstId(), {
    status: 'sent',
    delivered_at: t0 + hour + 2 * minute,
  })
  await tickPump(setup, t0 + 3 * hour)
  expect(textsSent(setup)).toEqual(['first', 'no'])
  expect(await stepsPassed(setup.productId)).toContain('ask no')
})

type Reached = [marketing: boolean, transactional: boolean]

it.each<[string, () => Promise<unknown>, Reached]>([
  ['an address', async () => {}, [true, true]],
  [
    'no address',
    () => env.DB.prepare("UPDATE profiles SET traits = '{}'").run(),
    [false, false],
  ],
  ['a stop of marketing', () => stop('marketing'), [false, true]],
  ['a full stop', () => stop('everything'), [false, false]],
])('C8.3: "can be reached" with %s', async (_, before, holds) => {
  setup.env = {
    ...setup.env,
    PREVIEW_FEATURES: 'flows,message_conditions,transactional',
  }
  await publish(
    flowOf([
      wait('w', 60),
      ask([{ medium: 'fake', op: 'reachable' }], [end('m')]),
      {
        ...ask(
          [{ medium: 'fake', op: 'reachable', transactional: true }],
          [end('t')],
        ),
        id: 'ask2',
      },
    ]),
  )
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: 'e1',
    traits: { fake_id: 'f_1' },
  })
  await pump(setup)
  await before()
  await tickPump(setup, (await receivedAt(setup.productId, 'e1')) + 2 * minute)
  const [marketing, transactional] = holds
  expect((await stepsPassed(setup.productId)).slice(1)).toEqual(
    marketing
      ? ['ask yes', 'm done']
      : ['ask no', `ask2 ${transactional ? 'yes' : 'no'}`].concat(
          transactional ? ['t done'] : [],
        ),
  )
})

const stop = (reach: string) =>
  env.DB.prepare(
    `INSERT INTO suppressions (product_id, medium, user_id, source, created_at, reach)
     VALUES (?1, 'fake', 'u_1', 'dashboard', 1, ?2)`,
  )
    .bind(setup.productId, reach)
    .run()

async function check(draft: unknown) {
  const { id } = await createIn(draft)
  return checkOk(setup, id)
}

async function createIn(draft: unknown, at = setup.env) {
  const made = await api('POST', '', { name: 'F', draft }, at)
  const json = (await made.json()) as {
    flow: { id: string }
    error?: { code: string }
  }
  return { status: made.status, id: json.flow?.id, code: json.error?.code }
}

it('C8.4: the check', async () => {
  const about = (all: object[], before: unknown[] = [first(), wait('w')]) =>
    check(flowOf([...before, ask(all, [end('a')])]))
  const problem = async (...args: Parameters<typeof about>) =>
    (await about(...args)).problems.map((one) => one.message).join()

  // The webhook kind reports nothing after the send.
  expect(await problem([{ message: 'first', op: 'read' }])).toMatch(
    /does not report whether a message was delivered or read/,
  )
  const quiet = await about([{ message: 'first', op: 'sent' }])
  expect(quiet).toMatchObject({ problems: [], warnings: [] })
  const soon = await about([{ message: 'first', op: 'sent' }], [first()])
  expect(soon.problems).toEqual([])
  expect(soon.warnings).toMatchObject([
    {
      step_id: 'ask',
      message: expect.stringContaining('Catalyst may not know yet'),
    },
  ])
  expect(await problem([{ message: 'gone', op: 'sent' }])).toMatch(
    /no longer in the flow/,
  )
  // Only one side of an earlier condition has it.
  expect(
    await problem(
      [{ message: 'first', op: 'sent' }],
      [
        {
          id: 'c',
          type: 'condition',
          all: [{ path: 'traits.a', op: 'exists' }],
          yes: [first()],
          no: [],
        },
      ],
    ),
  ).toMatch(/Not everyone who comes here has passed the message in step 2/)
  expect(await problem([{ medium: 'pigeon', op: 'reachable' }])).toMatch(
    /pigeon is not one of/,
  )
  expect(await problem([{ medium: 'fake', op: 'reachable' }])).toBe('')
})

it('C8: switched off nobody can set one, and live flows keep running', async () => {
  const off = { ...setup.env, PREVIEW_FEATURES: 'flows' }
  expect(await createIn(instead(), off)).toMatchObject({
    status: 400,
    code: 'invalid_condition',
  })
  expect(
    await createIn(
      flowOf([ask([{ medium: 'fake', op: 'reachable' }], [end('a')])]),
      off,
    ),
  ).toMatchObject({ status: 400, code: 'invalid_condition' })

  const id = await publish(instead())
  setup.env = off
  // What is there stays, and can be saved again.
  const again = await api('PATCH', `/${id}`, { draft: instead() })
  expect(again.status).toBe(200)
  const other = instead()
  other.steps[2] = ask([{ message: 'first', op: 'sent' }], [yes()])
  expect((await api('PATCH', `/${id}`, { draft: other })).status).toBe(400)

  const t0 = await enter()
  await setDelivery(await firstId(), { status: 'failed', reason: 'refused' })
  await tickPump(setup, t0 + hour + minute)
  expect(textsSent(setup)).toEqual(['first', 'yes'])
})

it('C8.5: Test takes a message for sent, delivered and not read, and one that is skipped for not sent', async () => {
  const fake = await connectKind(setup, 'fake', 'Fake')
  const draft = flowOf([
    first(),
    { ...message('lost', fake), message: { outcome: 'sent' } },
    wait('w'),
    ask(
      [
        { message: 'first', op: 'sent' },
        { message: 'lost', op: 'not_sent' },
        { message: 'lost', op: 'sent' },
        { medium: 'fake', op: 'reachable' },
      ],
      [],
    ),
  ])
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: 'e1',
  })
  await pump(setup)
  const { id } = await createFlowOk(setup, flowOf([]))
  expect((await api('PATCH', `/${id}`, { draft })).status).toBe(200)
  const response = await api('POST', `/${id}/test`, {
    event_id: 'e1',
  })
  const { path } = (await response.json()) as { path: object[] }
  expect(path.at(-1)).toMatchObject({
    took: 'no',
    checks: [
      { holds: true, sentence: null },
      { holds: true, sentence: null },
      { holds: false, sentence: 'The message in step 2 was not sent.' },
      { holds: false, sentence: 'The person has no address for fake.' },
    ],
    note: 'Test counts the message in step 1 as sent, delivered and not read. Test counts the message in step 2 as not sent, because it would be skipped.',
  })
})

it('C8: the timeline says what was found', async () => {
  await publish(instead())
  const t0 = await enter()
  await tickPump(setup, t0 + hour + minute)
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/users/u_1/timeline`,
    { session: setup.session, env: setup.env },
  )
  const { items } = (await response.json()) as { items: { moment?: object }[] }
  expect(items.map((item) => item.moment)).toContainEqual({
    what: 'checked',
    asked: 'the message in step 1 was not sent',
    held: false,
    found: ['The message in step 1 was sent, or may have been.'],
  })
})
