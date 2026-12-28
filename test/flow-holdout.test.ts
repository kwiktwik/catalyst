import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isHeldOut } from '../src/worker/flows/holdout'
import { type EventMessage, prune } from '../src/worker/pipeline'
import { call } from './api'
import {
  clearRuns,
  createFlowOk,
  flowCall,
  flowMessages,
  flowOf,
  handle,
  hour,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  problemsOf,
  pump,
  republish,
  runRows,
  stepsPassed,
  textsSent,
  tickPump,
  wait,
} from './flows'
import { mcpFor } from './mcp'
import { productRows } from './retention'
import { newEventId, type Setup } from './rules'
import { day } from './waits'

/** KWIK-2550 C13: people a flow holds out, and its goal (docs/FLOWS.md, "Holdout"). */

beforeEach(async () => {
  await clearRuns()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM flow_holdouts'),
    env.DB.prepare('DELETE FROM message_events'),
  ])
})

afterEach(() => {
  vi.unstubAllGlobals()
})

type Sent = {
  user: string
  at?: number
  name?: string
  properties?: Record<string, unknown>
}

/** One event that arrives at `at`, and everything it starts. Answers what each flow made of it. */
async function arrive(
  setup: Setup,
  { user, at = Date.now(), name = 'cart_abandoned', properties = {} }: Sent,
) {
  const event_id = newEventId()
  const event: EventMessage = {
    type: 'event',
    product_id: setup.productId,
    event_id,
    user_id: user,
    name,
    occurred_at: at,
    received_at: at,
    properties,
    traits: null,
  }
  await handle(setup.env, event, at)
  await pump(setup, at)
  const row = await env.DB.prepare(
    'SELECT outcomes FROM events WHERE product_id = ?1 AND event_id = ?2',
  )
    .bind(setup.productId, event_id)
    .first<{ outcomes: string }>()
  const outcomes = JSON.parse(row?.outcomes ?? '[]') as { result: string }[]
  return outcomes.map((outcome) => outcome.result).join()
}

/** The first `count` people of a flow on this side at this percent. */
async function peopleOf(
  flowId: string,
  percent: number,
  out: boolean,
  count = 1,
): Promise<string[]> {
  const found: string[] = []
  for (let i = 0; found.length < count; i++) {
    const user = `u_${i}`
    if ((await isHeldOut(flowId, user, percent)) === out) found.push(user)
  }
  return found
}

const rowsOf = async (setup: Setup, table: string) =>
  (await productRows(setup.productId))[table] ?? []

const holding = (setup: Setup, percent: number, more: object = {}) =>
  flowOf([message('s1', setup.channelId)], {
    holdout_percent: percent,
    ...more,
  })

/** A live flow with a key, where the product may have one. */
async function liveKeyed(setup: Setup, draft: object) {
  const allowed = { ...setup.env, PREVIEW_FEATURES: 'flows,flow_key' }
  const base = `/api/products/${setup.productId}/flows`
  const at = { session: setup.session, env: allowed }
  const made = await call('POST', base, {
    ...at,
    body: { name: 'Keyed', draft },
  })
  const { flow } = (await made.json()) as { flow: { id: string } }
  const live = await call('POST', `${base}/${flow.id}/publish`, {
    ...at,
    body: {},
  })
  expect(live.status).toBe(200)
  return flow
}

const setUrl = (setup: Setup) =>
  env.DB.prepare(
    `INSERT INTO message_event_urls (product_id, url, secret, created_at, updated_at)
     VALUES (?1, 'https://app.example.com/events', 's', 1, 1)`,
  )
    .bind(setup.productId)
    .run()

it('holds out 0, 10 and 50 percent, keeps everyone when it goes up, and no flow follows another', async () => {
  const users = Array.from({ length: 2000 }, (_, i) => `user_${i}`)
  const out = async (flowId: string, percent: number) => {
    const sides = await Promise.all(
      users.map((user) => isHeldOut(flowId, user, percent)),
    )
    return new Set(users.filter((_, index) => sides[index]))
  }
  expect((await out('flow_a', 0)).size).toBe(0)
  const ten = await out('flow_a', 10)
  const half = await out('flow_a', 50)
  expect(ten.size / 2000).toBeCloseTo(0.1, 1)
  expect(half.size / 2000).toBeCloseTo(0.5, 1)
  // The same people again, and nobody leaves when the number goes up.
  expect(await out('flow_a', 10)).toEqual(ten)
  let before = new Set<string>()
  for (const percent of [1, 2, 10, 11, 49, 50]) {
    const now = await out('flow_a', percent)
    expect([...before].filter((user) => !now.has(user))).toEqual([])
    before = now
  }
  // Of those one flow holds out, another holds out its own half, not all and not none.
  const other = await out('flow_b', 50)
  const both = [...half].filter((user) => other.has(user)).length
  expect(both / half.size).toBeGreaterThan(0.4)
  expect(both / half.size).toBeLessThan(0.6)
})

it('someone held out enters nothing; the event, the timeline, explain and one message event say so', async () => {
  const setup = await newFlowSetup()
  await setUrl(setup)
  const flow = await liveFlow(setup, holding(setup, 50))
  const [out = ''] = await peopleOf(flow.id, 50, true)
  const [inside = ''] = await peopleOf(flow.id, 50, false)
  expect(await arrive(setup, { user: out })).toBe('held_out')
  expect(await arrive(setup, { user: inside })).toBe('matched')

  expect(textsSent(setup)).toEqual(['s1'])
  expect(await runRows(setup.productId)).toMatchObject([{ user_id: inside }])
  expect(await rowsOf(setup, 'flow_holdouts')).toMatchObject([
    { user_id: out, flow_id: flow.id },
  ])
  const events = await rowsOf(setup, 'message_events')
  expect(events.filter((one) => one.user_id === out)).toMatchObject([
    {
      type: 'skipped',
      reason: 'holdout',
      delivery_id: '',
      rule_id: flow.id,
      rule_name: 'Cart reminder',
      flow_step_id: null,
      transactional: 0,
    },
  ])

  const timeline = await call(
    'GET',
    `/api/products/${setup.productId}/users/${out}/timeline`,
    { session: setup.session },
  )
  const { items } = (await timeline.json()) as { items: object[] }
  expect(items).toMatchObject([
    { type: 'flow', flow_id: flow.id, moment: { what: 'held_out' } },
    { type: 'event' },
  ])
  const agent = await mcpFor(setup)
  const [event] = (await rowsOf(setup, 'events')).filter(
    (one) => one.user_id === out,
  )
  const explained = JSON.stringify(
    await agent.tool('explain', { id: event?.event_id }),
  )
  expect(explained).toContain('Cart reminder: not started. Held out')
})

it('raising the percent lets those inside go on, and the same people stay out', async () => {
  const setup = await newFlowSetup()
  const steps = [wait('w1', 3600), message('s1', setup.channelId)]
  const flow = await liveFlow(setup, flowOf(steps, { holdout_percent: 10 }))
  const [low = ''] = await peopleOf(flow.id, 10, true)
  const later = (await peopleOf(flow.id, 10, false, 40)).filter(
    (user) => user !== low,
  )
  const sides = await Promise.all(
    later.map((user) => isHeldOut(flow.id, user, 50)),
  )
  const [moved = '', fresh = ''] = later.filter((_, index) => sides[index])
  const t = Date.now()
  expect(await arrive(setup, { user: low, at: t })).toBe('held_out')
  expect(await arrive(setup, { user: moved, at: t })).toBe('matched')
  await republish(setup, flow.id, flowOf(steps, { holdout_percent: 50 }))
  expect(await arrive(setup, { user: low, at: t + minute })).toBe('held_out')
  expect(await arrive(setup, { user: fresh, at: t + minute })).toBe('held_out')
  // Inside from before: that is what the event says, and the run goes on.
  expect(await arrive(setup, { user: moved, at: t + minute })).toBe(
    'already_in_flow',
  )
  await tickPump(setup, t + 2 * hour)
  expect(textsSent(setup)).toEqual(['s1'])
  expect(await arrive(setup, { user: moved, at: t + 3 * hour })).toBe(
    'held_out',
  )
})

it('with a time before someone may enter again, being held out counts once in that time', async () => {
  const setup = await newFlowSetup()
  await setUrl(setup)
  const flow = await liveKeyed(
    setup,
    holding(setup, 50, {
      no_reentry_seconds: 86_400,
      key: 'properties.order_id',
    }),
  )
  const [user = ''] = await peopleOf(flow.id, 50, true)
  const t = Date.now() - 3 * day
  const send = (at: number, order_id: string) =>
    arrive(setup, { user, at, properties: { order_id } })
  const counts = async () => [
    (await rowsOf(setup, 'flow_holdouts')).length,
    (await rowsOf(setup, 'message_events')).length,
  ]
  expect(await send(t, 'A')).toBe('held_out')
  expect(await send(t + day - 1, 'A')).toBe('held_out')
  expect(await counts()).toEqual([1, 1])
  // Another order is another entry, on the same side.
  expect(await send(t + day - 1, 'B')).toBe('held_out')
  expect(await counts()).toEqual([2, 2])
  expect(await send(t + day, 'A')).toBe('held_out')
  expect(await counts()).toEqual([3, 3])
})

it('the check refuses a holdout with a transactional message, and numbers outside the limits', async () => {
  const setup = await newFlowSetup()
  const step = message('s1', setup.channelId)
  const needed = { ...step, transactional: true }
  const allowed = { ...setup.env, PREVIEW_FEATURES: 'flows,transactional' }
  const made = await call('POST', `/api/products/${setup.productId}/flows`, {
    session: setup.session,
    env: allowed,
    body: { name: 'Needed', draft: flowOf([needed], { holdout_percent: 10 }) },
  })
  const { flow } = (await made.json()) as { flow: { id: string } }
  const publish = await call(
    'POST',
    `/api/products/${setup.productId}/flows/${flow.id}/publish`,
    { session: setup.session, env: allowed, body: {} },
  )
  expect(publish.status).toBe(409)
  expect(await publish.text()).toContain('cannot hold people out')

  const fields = async (more: object) =>
    (await problemsOf(setup, flowOf([step], more))).map((one) => one.field)
  for (const holdout_percent of [1, 50, 0]) {
    expect(await fields({ holdout_percent })).toEqual([])
  }
  for (const holdout_percent of [-1, 51, 2.5]) {
    expect(await fields({ holdout_percent })).toEqual(['holdout_percent'])
  }
  for (const days of [1, 30]) {
    expect(await fields({ goal: { event: 'order_paid', days } })).toEqual([])
  }
  for (const days of [0, 31, 1.5, null]) {
    expect(await fields({ goal: { event: 'order_paid', days } })).toEqual([
      'goal.days',
    ])
  }
  expect(await fields({ goal: { event: '', days: 7 } })).toEqual(['goal.event'])
})

it('counts the goal on both sides, to the last moment of its days', async () => {
  const setup = await newFlowSetup()
  const steps = [message('s1', setup.channelId)]
  const goal = { event: 'order_paid', days: 2 }
  const more = { holdout_percent: 50, goal }
  const flow = await liveFlow(setup, flowOf(steps, more))
  // Published long ago, so the days before now count.
  await env.DB.prepare(
    'UPDATE flow_versions SET created_at = 1 WHERE flow_id = ?1',
  )
    .bind(flow.id)
    .run()
  const t = Date.now() - 5 * day
  for (const out of [true, false]) {
    const [early, edge, late, never, twice] = (await peopleOf(
      flow.id,
      50,
      out,
      5,
    )) as [string, string, string, string, string]
    const paid = (user: string, at: number) =>
      arrive(setup, { user, at, name: 'order_paid' })
    // Before the flow, it is no goal of the flow.
    await paid(early, t - minute)
    for (const user of [early, edge, late, never, twice]) {
      expect(await arrive(setup, { user, at: t })).toBe(
        out ? 'held_out' : 'matched',
      )
    }
    await paid(edge, t + 2 * day)
    await paid(late, t + 2 * day + 1)
    // One person is one, however often they come and pay.
    await arrive(setup, { user: twice, at: t + minute })
    await paid(twice, t + hour)
    await paid(twice, t + 2 * hour)
  }
  const response = await flowCall(setup, 'GET', `/${flow.id}/goal`)
  expect(await response.json()).toMatchObject({
    goal: {
      ...goal,
      entered: { people: 5, did: 2 },
      held_out: { people: 5, did: 2 },
    },
  })
  const agent = await mcpFor(setup)
  expect(
    JSON.stringify(await agent.tool('list_flow_people', { flow_id: flow.id })),
  ).toContain('held_out')
  const people = await flowCall(setup, 'GET', `/${flow.id}/people`)
  expect(await people.json()).toMatchObject({ entered: 6, held_out: 6 })

  // Another percent is another comparison: it begins where that one does.
  await republish(
    setup,
    flow.id,
    flowOf(steps, { ...more, holdout_percent: 20 }),
  )
  const again = await flowCall(setup, 'GET', `/${flow.id}/goal`)
  expect(await again.json()).toMatchObject({
    goal: { entered: { people: 0 }, held_out: { people: 0 } },
  })
})

it('in a flow with a key the goal counts for its own order', async () => {
  const setup = await newFlowSetup()
  const flow = await liveKeyed(
    setup,
    holding(setup, 50, {
      key: 'properties.order_id',
      goal: { event: 'order_done', days: 1 },
    }),
  )
  const t = Date.now()
  for (const out of [true, false]) {
    const [user = ''] = await peopleOf(flow.id, 50, out)
    for (const order_id of ['A', 'B']) {
      await arrive(setup, { user, at: t, properties: { order_id } })
    }
    const done = { user, at: t + minute, name: 'order_done' }
    await arrive(setup, { ...done, properties: { order_id: 'B' } })
    await arrive(setup, { ...done, properties: { order_id: 'C' } })
  }
  const response = await flowCall(setup, 'GET', `/${flow.id}/goal`)
  expect(await response.json()).toMatchObject({
    goal: { entered: { people: 2, did: 1 }, held_out: { people: 2, did: 1 } },
  })
})

it('Test says it under stops', async () => {
  const setup = await newFlowSetup()
  const { id } = await createFlowOk(setup, holding(setup, 50))
  const agent = await mcpFor(setup, 'build')
  for (const out of [true, false]) {
    const [user = ''] = await peopleOf(id, 50, out)
    await arrive(setup, { user })
    const [event] = (await rowsOf(setup, 'events')).filter(
      (one) => one.user_id === user,
    )
    const response = await flowCall(setup, 'POST', `/${id}/test`, {
      event_id: event?.event_id,
    })
    const { stops } = (await response.json()) as { stops: { code: string }[] }
    expect(stops.map((stop) => stop.code)).toEqual(out ? ['held_out'] : [])
    const tool = JSON.stringify(
      await agent.tool('test_flow', { flow_id: id, event_id: event?.event_id }),
    )
    expect(tool.includes('held_out')).toBe(out)
  }
})

it('goes with its person, and after its days', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, holding(setup, 50))
  const [first = '', second = ''] = await peopleOf(flow.id, 50, true, 2)
  const t = Date.now()
  await arrive(setup, { user: first, at: t })
  await arrive(setup, { user: second, at: t })
  const gone = await call(
    'DELETE',
    `/api/products/${setup.productId}/users/${first}`,
    { session: setup.session },
  )
  expect(gone.status).toBe(200)
  expect(await rowsOf(setup, 'flow_holdouts')).toMatchObject([
    { user_id: second },
  ])
  await prune(setup.env, t + 30 * day)
  expect(await rowsOf(setup, 'flow_holdouts')).toHaveLength(1)
  await prune(setup.env, t + 400 * day)
  expect(await rowsOf(setup, 'flow_holdouts')).toEqual([])
})

it('R0: a flow without any of it does and says what it did before', async () => {
  const setup = await newFlowSetup()
  await setUrl(setup)
  const steps = [message('s1', setup.channelId), wait('w1', 60)]
  const flow = await liveFlow(setup, flowOf(steps))
  const t = Date.now()
  for (let i = 0; i < 20; i++) {
    expect(await arrive(setup, { user: `u_${i}`, at: t })).toBe('matched')
    expect(await arrive(setup, { user: `u_${i}`, at: t })).toBe(
      'already_in_flow',
    )
  }
  expect(await flowMessages(setup.productId)).toEqual(
    Array.from({ length: 20 }, () => 's1 sent'),
  )
  expect(new Set(await stepsPassed(setup.productId))).toEqual(
    new Set(['s1 done']),
  )
  expect(await rowsOf(setup, 'flow_holdouts')).toEqual([])
  const events = await rowsOf(setup, 'message_events')
  expect(new Set(events.map((one) => `${one.type} ${one.reason}`))).toEqual(
    new Set(['sent null']),
  )
  // Nothing new is in what is stored of the flow.
  const [version] = await rowsOf(setup, 'flow_versions')
  expect(Object.keys(JSON.parse(String(version?.definition))).sort()).toEqual([
    'entry',
    'exit_events',
    'steps',
    'trigger',
  ])
  const answer = await flowCall(setup, 'GET', `/${flow.id}/goal`)
  expect(await answer.json()).toEqual({ goal: null })
})
