import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { decideFlows, dispatch } from '../src/worker/pipeline'
import { call } from './api'
import {
  createFlowOk,
  end,
  type FlowDelivery,
  type FlowJson,
  flowCall,
  flowMessages,
  flowOf,
  flowStatus,
  hour,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  onlyRun,
  publishOk,
  pump,
  pumpEvents,
  republish,
  runRows,
  stepsPassed,
  textsSent,
  tickPump,
  turnOff,
  wait,
} from './flows'
import { identify } from './ingest'
import {
  createRuleOk,
  deliveryRows,
  newEventId,
  removeChannel,
  type Setup,
} from './rules'
import { agoIso, connectKind, receivedAt, trackOk } from './waits'

/** KWIK-2175: publishing a flow, people going through it, exits, and what is checked before a send. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const enter = (setup: Setup, extra: object = {}) =>
  trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1', ...extra })

/** Enters `u_1` ten minutes ago, so an exit event can come before or after it. */
async function enterEarlier(setup: Setup) {
  const eventId = await enter(setup, { occurred_at: agoIso(10 * minute) })
  await pump(setup)
  return receivedAt(setup.productId, eventId)
}

const pay = (setup: Setup, agoMs: number, userId = 'u_1') =>
  trackOk(setup, {
    event: 'order_paid',
    user_id: userId,
    occurred_at: agoIso(agoMs),
  })

type Outcome = { result: string; flow_id?: string; flow_name?: string }

async function outcomesOf(setup: Setup, eventId: string): Promise<Outcome[]> {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/events?event_id=${eventId}`,
    { session: setup.session },
  )
  const { events } = (await response.json()) as {
    events: { outcomes: Outcome[] }[]
  }
  return events[0]?.outcomes ?? []
}

it('9.1: waits, a condition, messages and an end, with the webhook body in its old shape', async () => {
  const setup = await newFlowSetup()
  const to = setup.channelId
  const flow = await liveFlow(
    setup,
    flowOf([
      wait('s1', 3600),
      message('s2', to, 'Hi {{ user.traits.name }}'),
      wait('s3', 7200),
      {
        id: 's4',
        type: 'condition',
        all: [
          { event: 'app_opened', op: 'not_happened' },
          { path: 'properties.total', op: 'gte', value: 500 },
          { path: 'traits.plan', op: 'eq', value: 'pro' },
        ],
        yes: [message('s5', to, 'Last call'), end('s6')],
        no: [],
      },
      message('s7', to, 'Never on the yes side'),
    ]),
  )
  expect(flow).toMatchObject({ status: 'on', live_version: 1 })
  const eventId = await enter(setup, {
    properties: { total: 700 },
    traits: { name: 'Asha' },
  })
  await pump(setup)
  const t0 = await receivedAt(setup.productId, eventId)
  expect(await onlyRun(setup.productId)).toMatchObject({
    status: 'active',
    step_id: 's1',
    due_at: t0 + hour,
    lease_until: null,
  })

  await tickPump(setup, t0 + hour - 1)
  expect(textsSent(setup)).toEqual([])
  const first = t0 + hour + 20_000
  await tickPump(setup, first)
  expect(textsSent(setup)).toEqual(['Hi Asha'])
  const [delivery] = (await deliveryRows(setup.productId)) as FlowDelivery[]
  expect(JSON.parse(setup.receiver.received[0]?.body ?? '')).toMatchObject({
    delivery_id: delivery?.id,
    rule: { id: flow.id, name: 'Cart reminder' },
    event: { event_id: eventId, name: 'cart_abandoned' },
    user: { id: 'u_1' },
  })
  // After a message the next wait counts from it, and traits are read when they are needed.
  expect((await onlyRun(setup.productId)).due_at).toBe(first + 2 * hour)
  await identify(setup, { user_id: 'u_1', traits: { plan: 'pro' } })
  await tickPump(setup, first + 2 * hour)
  expect(textsSent(setup)).toEqual(['Hi Asha', 'Last call'])
  expect(await stepsPassed(setup.productId)).toEqual([
    's1 done',
    's2 done',
    's3 done',
    's4 yes',
    's5 done',
    's6 done',
  ])
  expect(await onlyRun(setup.productId)).toMatchObject({
    status: 'finished',
    step_id: null,
    due_at: null,
  })
  expect(await outcomesOf(setup, eventId)).toEqual([
    {
      result: 'matched',
      flow_id: flow.id,
      flow_name: 'Cart reminder',
      deliveries: [
        { id: delivery?.id, status: 'sent' },
        { id: expect.any(String), status: 'sent' },
      ],
    },
  ])
})

it('9.1: the no side goes on with the outer list, and an event since entering is seen', async () => {
  const setup = await newFlowSetup()
  const to = setup.channelId
  await liveFlow(
    setup,
    flowOf([
      wait('s1', 60),
      {
        id: 's2',
        type: 'condition',
        all: [{ event: 'app_opened', op: 'not_happened' }],
        yes: [end('s3')],
        no: [wait('s4', 60), message('s5', to)],
      },
      message('s6', to),
    ]),
  )
  const t0 = await enterEarlier(setup)
  await trackOk(setup, {
    event: 'app_opened',
    user_id: 'u_1',
    occurred_at: agoIso(5 * minute),
  })
  await pump(setup)
  await tickPump(setup, t0 + minute)
  await tickPump(setup, t0 + 2 * minute)
  expect(await flowMessages(setup.productId)).toEqual(['s5 sent', 's6 sent'])
  expect(await stepsPassed(setup.productId)).toEqual([
    's1 done',
    's2 no',
    's4 done',
    's5 done',
    's6 done',
  ])
})

it('9.1: a trigger condition, an old event and a sample start nothing; every_time takes a person twice', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(
    setup,
    flowOf([wait('s1', 60)], {
      entry: 'every_time',
      trigger: {
        event: 'cart_abandoned',
        conditions: [{ path: 'properties.total', op: 'gte', value: 500 }],
      },
    }),
  )
  const low = await enter(setup, { properties: { total: 200 } })
  const old = await enter(setup, {
    properties: { total: 900 },
    occurred_at: agoIso(25 * hour),
  })
  await pump(setup)
  expect(await runRows(setup.productId)).toEqual([])
  expect(await outcomesOf(setup, low)).toMatchObject([
    {
      result: 'condition_failed',
      flow_id: flow.id,
      path: 'properties.total',
      found: '200',
      needed: '500',
    },
  ])
  expect(await outcomesOf(setup, old)).toEqual([{ result: 'too_old' }])

  for (let i = 0; i < 2; i++) {
    await enter(setup, { properties: { total: 900 } })
  }
  await pump(setup)
  expect(await runRows(setup.productId)).toHaveLength(2)
})

it('9.3, 9.12: two events for one person at the same moment start one run, and the other says why not', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, flowOf([wait('s1', 60)]))
  const ids = [await enter(setup), await enter(setup)]
  // Both are stored before either is decided.
  const on = setup.env
  setup.env = { ...on, PREVIEW_FEATURES: '' }
  await pump(setup)
  setup.env = on
  await env.DB.prepare(
    'UPDATE events SET flows_decided_at = NULL WHERE product_id = ?1',
  )
    .bind(setup.productId)
    .run()
  await Promise.all(
    ids.map((event_id) =>
      decideFlows(
        setup.env,
        { product_id: setup.productId, event_id },
        Date.now(),
      ),
    ),
  )
  expect(await runRows(setup.productId)).toHaveLength(1)
  const results = await Promise.all(ids.map((id) => outcomesOf(setup, id)))
  expect(
    results
      .flat()
      .map((item) => item.result)
      .sort(),
  ).toEqual(['already_in_flow', 'matched'])

  // Someone who is inside twice as often as the new version allows is inside too.
  await env.DB.prepare(
    "UPDATE flow_runs SET entry = 'every_time' WHERE flow_id = ?1",
  )
    .bind(flow.id)
    .run()
  const third = await enter(setup)
  await pump(setup)
  expect(await outcomesOf(setup, third)).toMatchObject([
    { result: 'already_in_flow' },
  ])
  expect(await runRows(setup.productId)).toHaveLength(1)

  // Out again, the next event starts a new run.
  await pay(setup, 0, 'u_1')
  await env.DB.prepare("UPDATE flow_runs SET status = 'finished'").run()
  await enter(setup)
  await pump(setup)
  expect(await runRows(setup.productId)).toHaveLength(2)
})

it('9.4: a replay starts nothing its first copy did not start', async () => {
  const setup = await newFlowSetup()
  const eventId = newEventId()
  await enter(setup, { event_id: eventId })
  await pump(setup)
  // Published after the event, whose replay a rule would take.
  const flow = await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  await enter(setup, { event_id: eventId })
  await pump(setup)
  expect(await runRows(setup.productId)).toEqual([])

  // Turned down by a condition, then replayed when the flow has none.
  await republish(
    setup,
    flow.id,
    flowOf([message('s1', setup.channelId)], {
      trigger: {
        event: 'cart_abandoned',
        conditions: [{ path: 'properties.total', op: 'exists' }],
      },
    }),
  )
  const second = newEventId()
  await enter(setup, { event_id: second })
  await pump(setup)
  await republish(setup, flow.id, flowOf([message('s1', setup.channelId)]))
  await enter(setup, { event_id: second, properties: { total: 1 } })
  await pump(setup)
  expect(await runRows(setup.productId)).toEqual([])
  expect(textsSent(setup)).toEqual([])

  // A row written by code that knows no flows is closed too.
  await env.DB.prepare(
    `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     VALUES (?1, 'evt_before', 'cart_abandoned', 'u_1', ?2, ?2, '{}')`,
  )
    .bind(setup.productId, Date.now())
    .run()
  await enter(setup, { event_id: 'evt_before' })
  await pump(setup)
  expect(await runRows(setup.productId)).toEqual([])
})

it('9.5: a message without an address, of an unsubscribed person, with a missing value or a removed channel is skipped, and the flow goes on', async () => {
  const setup = await newFlowSetup()
  const fake = await connectKind(setup, 'fake', 'Fake')
  const gone = await connectKind(setup, 'fake', 'Gone')
  const toFake = (id: string, channelId: string) => ({
    id,
    type: 'message',
    channel_id: channelId,
    message: { outcome: 'sent' },
  })
  await liveFlow(
    setup,
    flowOf([
      toFake('no_address', fake),
      wait('w1', 60),
      toFake('unsubscribed', fake),
      toFake('removed', gone),
      message('missing', setup.channelId, 'Hi {{ user.traits.nick }}'),
      message('last', setup.channelId),
    ]),
  )
  await enter(setup)
  await pump(setup)
  await identify(setup, { user_id: 'u_1', traits: { fake_id: 'f_1' } })
  await env.DB.prepare(
    `INSERT INTO suppressions (product_id, medium, user_id, source, created_at) VALUES (?1, 'fake', 'u_1', 'api', 1)`,
  )
    .bind(setup.productId)
    .run()
  await removeChannel(setup, gone)
  // The wait counts from the message before it, not from the event.
  const waiting = await onlyRun(setup.productId)
  expect(waiting).toMatchObject({ status: 'active', step_id: 'w1' })
  await tickPump(setup, Number(waiting.due_at))
  expect(await flowMessages(setup.productId)).toEqual([
    'last sent',
    'missing skipped missing_variable',
    'no_address skipped no_address',
    'removed skipped channel_removed',
    'unsubscribed skipped unsubscribed',
  ])
  expect((await onlyRun(setup.productId)).status).toBe('finished')
})

it('9.5, 9.7: an exit event ends the run and its retrying message; one from before entering does not', async () => {
  const setup = await newFlowSetup()
  await liveFlow(
    setup,
    flowOf([message('s1', setup.channelId), wait('s2', 3600)]),
  )
  setup.receiver.reply(500)
  const t0 = await enterEarlier(setup)
  expect(await flowMessages(setup.productId)).toEqual(['s1 scheduled'])

  await pay(setup, 20 * minute)
  await pump(setup)
  expect((await onlyRun(setup.productId)).status).toBe('active')
  await pay(setup, 5 * minute, 'u_2')
  await pump(setup)
  expect((await onlyRun(setup.productId)).status).toBe('active')

  await pay(setup, 5 * minute)
  await pump(setup)
  expect(await onlyRun(setup.productId)).toMatchObject({
    status: 'ended',
    exit_reason: 'exit_event_happened',
  })
  setup.receiver.reply(200)
  setup.receiver.received.length = 0
  await tickPump(setup, t0 + 2 * hour)
  expect(setup.receiver.received).toHaveLength(0)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    status: 'skipped',
    reason: 'exit_event_happened',
    last_error: 'order_paid',
  })
})

it('9.5: an exit event is seen when the run goes on and before a send, whatever order the events arrive in', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  // It arrived first and happened second.
  await pay(setup, 5 * minute)
  await pump(setup)
  await enterEarlier(setup)
  expect((await onlyRun(setup.productId)).exit_reason).toBe(
    'exit_event_happened',
  )
  expect(await flowMessages(setup.productId)).toEqual([])

  // It is stored between the run's step and the send, and flows have not looked at it.
  await enter(setup, { user_id: 'u_2', occurred_at: agoIso(10 * minute) })
  await pumpEvents(setup)
  const [delivery] = setup.sends.take() as { id: string }[]
  await env.DB.prepare(
    `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     VALUES (?1, 'evt_paid', 'order_paid', 'u_2', ?2, ?2, '{}')`,
  )
    .bind(setup.productId, Date.now())
    .run()
  await dispatch(setup.env, delivery?.id ?? '', Date.now())
  expect(await flowMessages(setup.productId)).toEqual([
    's1 skipped exit_event_happened',
  ])
  expect(setup.receiver.received).toHaveLength(0)
})

it('9.6: a message still retrying when its run finishes is sent, and the flow is finishing until then', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  setup.receiver.reply(500)
  await enter(setup)
  const t0 = Date.now()
  await pump(setup, t0)
  expect((await onlyRun(setup.productId)).status).toBe('finished')
  expect(await turnOff(setup, flow.id, 'finish')).toMatchObject({
    status: 'finishing',
    people_inside: 0,
  })
  await tickPump(setup, t0 + 30_000)
  expect(await flowStatus(setup, flow.id)).toBe('finishing')

  setup.receiver.reply(200)
  await tickPump(setup, t0 + minute)
  expect(await flowMessages(setup.productId)).toEqual(['s1 sent'])
  await tickPump(setup, t0 + 2 * minute)
  expect(await flowStatus(setup, flow.id)).toBe('off')
})

it('9.1: turning off stops the people inside, or lets them finish while nobody new enters', async () => {
  const setup = await newFlowSetup()
  const steps = [
    message('s1', setup.channelId),
    wait('s2', 60),
    message('s3', setup.channelId),
  ]
  const flow = await liveFlow(setup, flowOf(steps))
  const t0 = Date.now()
  await enter(setup)
  await pump(setup, t0)
  expect(await turnOff(setup, flow.id, 'finish')).toMatchObject({
    status: 'finishing',
    people_inside: 1,
  })
  await enter(setup, { user_id: 'u_2' })
  await pump(setup, t0)
  expect(await runRows(setup.productId)).toHaveLength(1)
  await tickPump(setup, t0 + 2 * minute)
  expect(await flowMessages(setup.productId)).toEqual(['s1 sent', 's3 sent'])
  await tickPump(setup, t0 + 3 * minute)
  expect(await flowStatus(setup, flow.id)).toBe('off')

  // On again, and stopped with a first message that is still retrying.
  expect(await publishOk(setup, flow.id)).toMatchObject({
    status: 'on',
    live_version: 2,
  })
  setup.receiver.reply(500)
  await enter(setup, { user_id: 'u_3' })
  await pump(setup, t0)
  expect(await turnOff(setup, flow.id)).toMatchObject({
    status: 'off',
    people_inside: 0,
  })
  setup.receiver.received.length = 0
  await tickPump(setup, t0 + hour)
  expect(setup.receiver.received).toHaveLength(0)
  expect(await flowMessages(setup.productId)).toContain('s1 skipped flow_off')

  // Off already: nothing to do, and nothing in the log.
  await turnOff(setup, flow.id)
  const log = await call('GET', `/api/products/${setup.productId}/changes`, {
    session: setup.session,
  })
  const { changes } = (await log.json()) as {
    changes: { target: string; action: string }[]
  }
  expect(
    changes.filter((one) => one.target === 'flow').map((one) => one.action),
  ).toEqual(['turned_off', 'turned_on', 'turned_off', 'turned_on', 'created'])
})

it('9.1: deleting a flow stops everyone inside, and so does deleting its product', async () => {
  const setup = await newFlowSetup()
  const steps = [wait('s1', 60), message('s2', setup.channelId)]
  const one = await liveFlow(setup, flowOf(steps))
  await liveFlow(setup, flowOf(steps))
  const t0 = Date.now()
  await enter(setup)
  await pump(setup, t0)
  expect((await flowCall(setup, 'DELETE', `/${one.id}`)).status).toBe(200)
  const byFlow = new Map(
    (await runRows(setup.productId)).map((run) => [run.flow_id, run]),
  )
  expect(byFlow.get(one.id)).toMatchObject({
    status: 'ended',
    exit_reason: 'flow_off',
  })
  await call('DELETE', `/api/products/${setup.productId}`, {
    session: setup.session,
  })
  await tickPump(setup, t0 + hour)
  expect(
    (await runRows(setup.productId)).map((run) => run.exit_reason),
  ).toEqual(['flow_off', 'flow_off'])
  expect(setup.receiver.received).toHaveLength(0)
})

it('9.7, 9.8: a person inside keeps the version they entered, its message and its exit events', async () => {
  const setup = await newFlowSetup()
  const steps = (text: string) => [
    wait('s1', 3600),
    message('s2', setup.channelId, text),
  ]
  const flow = await liveFlow(setup, flowOf(steps('Old')))
  await enter(setup, { user_id: 'u_2', occurred_at: agoIso(10 * minute) })
  const t0 = await enterEarlier(setup)
  const live = await republish(
    setup,
    flow.id,
    flowOf(steps('New'), { exit_events: ['refunded'] }),
  )
  expect(live).toMatchObject({ live_version: 2, people_inside: 2 })
  await enter(setup, { user_id: 'u_3', occurred_at: agoIso(10 * minute) })
  await pump(setup)
  // The old version's exit event takes u_1 out, not u_3, and the new one's nobody on the old.
  await pay(setup, 5 * minute)
  await pay(setup, 5 * minute, 'u_3')
  await trackOk(setup, {
    event: 'refunded',
    user_id: 'u_2',
    occurred_at: agoIso(5 * minute),
  })
  await pump(setup)
  const statusOf = new Map(
    (await runRows(setup.productId)).map((run) => [run.user_id, run.status]),
  )
  expect(Object.fromEntries(statusOf)).toEqual({
    u_1: 'ended',
    u_2: 'active',
    u_3: 'active',
  })
  await tickPump(setup, t0 + 2 * hour)
  expect(textsSent(setup).sort()).toEqual(['New', 'Old'])
})

it('9.1: publishing checks the draft, publishes once, and refuses an older revision', async () => {
  const setup = await newFlowSetup()
  const publish = (flow: FlowJson, revision?: number) =>
    flowCall(setup, 'POST', `/${flow.id}/publish`, { revision })
  const empty = await createFlowOk(setup, flowOf([wait('s1', null)]))
  const refused = await publish(empty)
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({
    error: { code: 'flow_has_problems', problems: [{ step_id: 's1' }] },
  })

  const flow = await createFlowOk(setup, flowOf([wait('s1', 60)]))
  // Two clicks at once, then another: one version.
  const both = await Promise.all([publish(flow), publish(flow)])
  expect(both.map((response) => response.status)).toEqual([200, 200])
  expect(await publishOk(setup, flow.id)).toMatchObject({
    status: 'on',
    live_version: 1,
    revision: 2,
  })
  const stale = await publish(flow, 1)
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({
    error: { code: 'changed', revision: 2 },
  })
  const wrong = await flowCall(setup, 'POST', `/${flow.id}/turn-off`, {
    people: 'maybe',
  })
  expect(wrong.status).toBe(400)
  expect(await flowStatus(setup, flow.id)).toBe('on')
})

it('9.12: rules and flows on one event each have their result, also after a replay', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'rule' },
  })
  const eventId = newEventId()
  for (let copy = 0; copy < 2; copy++) {
    await enter(setup, { event_id: eventId })
    await pump(setup)
    expect(await outcomesOf(setup, eventId)).toMatchObject([
      { result: 'matched', rule_id: rule.id, delivery: { status: 'sent' } },
      { result: 'matched', flow_id: flow.id },
    ])
  }
  expect(textsSent(setup).sort()).toEqual(['rule', 's1'])
})
