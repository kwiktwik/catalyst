import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import {
  createFlowOk,
  end,
  flowCall,
  flowOf,
  hour,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  onlyRun,
  pump,
  tickPump,
  turnOff,
  wait,
} from './flows'
import type { statusOf } from './home'
import { mcpFor } from './mcp'
import { createRuleOk, deliveryRows, removeChannel, type Setup } from './rules'
import { trackOk } from './waits'

/** KWIK-2177 11.1 and 11.2: a flow beside the rules on every screen, and for an agent. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const enter = (setup: Setup, userId = 'u_1', event = 'cart_abandoned') =>
  trackOk(setup, { event, user_id: userId })

async function get<T>(setup: Setup, path: string, vars = {}): Promise<T> {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}${path}`,
    { session: setup.session, env: { ...env, ...vars } },
  )
  expect(response.status).toBe(200)
  return (await response.json()) as T
}

const off = { PREVIEW_FEATURES: '' }

type Counts = Record<string, { people_inside: number; sent_7_days: number }>
const countsOf = async (setup: Setup, vars = {}) =>
  (await get<{ counts: Counts }>(setup, '/rules/counts', vars)).counts

type Listed = {
  id: string
  name: string
  status: string
  trigger_event: string
  conditions: number
  messages: number
  channel_ids: string[]
  unpublished_changes: boolean
}
const flowsOf = async (setup: Setup) =>
  (await get<{ flows: Listed[] }>(setup, '/flows')).flows

/** Waits a minute, sends, asks whether the person is on "pro", waits an hour, sends again. */
const reminder = (channelId: string) =>
  flowOf([
    wait('s1', 60),
    message('s2', channelId, 'Your cart'),
    {
      id: 's3',
      type: 'condition',
      all: [{ path: 'traits.plan', op: 'eq', value: 'pro' }],
      yes: [end('s4')],
      no: [],
    },
    wait('s5', 3600),
    message('s6', channelId, 'Hi {{ user.traits.first_name }}'),
  ])

/** `u_1` went through the whole flow: `s2` was sent, `s6` skipped for a missing name. */
async function wholeWay(setup: Setup) {
  const flow = await liveFlow(setup, reminder(setup.channelId))
  const eventId = await enter(setup)
  await pump(setup)
  const t0 = (await onlyRun(setup.productId)).due_at as number
  await tickPump(setup, t0)
  await tickPump(setup, t0 + hour)
  expect((await onlyRun(setup.productId)).status).toBe('finished')
  return { flow, eventId, t0 }
}

it('11.1: the list says of each flow what people go through now, and counts people and messages of flows and rules', async () => {
  const setup = await newFlowSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'rule' },
    wait_seconds: 3600,
  })
  const atOnce = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'at once' },
  })
  const flow = await liveFlow(
    setup,
    flowOf([message('s1', setup.channelId), wait('s2')]),
  )
  const draft = await createFlowOk(setup, undefined, 'Empty')
  for (const userId of ['u_1', 'u_2']) await enter(setup, userId)
  await enter(setup, 'u_1')
  await pump(setup)

  expect(await flowsOf(setup)).toMatchObject([
    {
      id: flow.id,
      status: 'on',
      trigger_event: 'cart_abandoned',
      conditions: 0,
      messages: 1,
      channel_ids: [setup.channelId],
      unpublished_changes: false,
    },
    { id: draft.id, status: 'draft', trigger_event: '', messages: 0 },
  ])
  const counts = await countsOf(setup)
  expect(counts).toEqual({
    // Three messages wait, for two people.
    [rule.id]: { people_inside: 2, sent_7_days: 0 },
    [atOnce.id]: { people_inside: 0, sent_7_days: 3 },
    // `u_1` was already inside the second time.
    [flow.id]: { people_inside: 2, sent_7_days: 2 },
  })

  // An edit that is not published changes nothing people go through.
  const edited = flowOf([], { trigger: { event: 'signed_up' } })
  await flowCall(setup, 'PATCH', `/${flow.id}`, { draft: edited })
  expect((await flowsOf(setup))[0]).toMatchObject({
    trigger_event: 'cart_abandoned',
    messages: 1,
    unpublished_changes: true,
  })

  // Older than a week, or failed after all.
  await env.DB.prepare(
    `UPDATE deliveries SET sent_at = sent_at - ?2, status = CASE user_id WHEN 'u_2' THEN 'failed' ELSE status END
     WHERE product_id = ?1 AND rule_id = ?3`,
  )
    .bind(setup.productId, 8 * 24 * hour, flow.id)
    .run()
  expect((await countsOf(setup))[flow.id]?.sent_7_days).toBe(0)
  // With the switch off nobody moves, and the rules still count.
  expect(await countsOf(setup, off)).toEqual({
    [rule.id]: counts[rule.id],
    [atOnce.id]: counts[atOnce.id],
  })
})

type Message = {
  id: string
  rule_id: string
  rule_name: string
  rule_deleted: boolean
  flow_id: string | null
  flow_step_id: string | null
  status: string
  reason: string | null
}

it('11.2: a flow’s message is listed with its flow, found by it, and tells the steps it took', async () => {
  const setup = await newFlowSetup()
  await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'rule' },
  })
  const { flow } = await wholeWay(setup)
  const path = `/deliveries?rule_id=${flow.id}`
  const list = async () =>
    (await get<{ deliveries: Message[] }>(setup, path)).deliveries
  const of = {
    rule_id: flow.id,
    rule_name: 'Cart reminder',
    rule_deleted: false,
    flow_id: flow.id,
  }
  const found = await list()
  expect(found).toMatchObject([
    {
      ...of,
      flow_step_id: 's6',
      status: 'skipped',
      reason: 'missing_variable',
    },
    { ...of, flow_step_id: 's2', status: 'sent', reason: null },
  ])
  const all = await get<{ deliveries: Message[] }>(setup, '/deliveries')
  expect(all.deliveries.filter((one) => one.flow_id === null)).toMatchObject([
    { rule_name: 'Welcome', flow_step_id: null },
  ])

  const { steps } = await get<{ steps: { text: string }[] }>(
    setup,
    `/deliveries/${found[1]?.id}`,
  )
  expect(steps.map((step) => step.text)).toEqual([
    'cart_abandoned received',
    'Entered "Cart reminder"',
    'Reached this message',
    'Accepted by the provider',
  ])

  expect((await flowCall(setup, 'DELETE', `/${flow.id}`)).status).toBe(200)
  expect(await list()).toMatchObject([
    { rule_name: 'Cart reminder', rule_deleted: true },
    { rule_name: 'Cart reminder', rule_deleted: true },
  ])
})

type Item = {
  type: string
  flow_id?: string
  flow_name?: string
  flow_deleted?: boolean
  moment?: object
  event?: { outcomes: object[] }
  delivery?: { flow_step_id: string }
}
type Page = { items: Item[]; next_before: string | null }

it('11.2: the event lists what each flow made of it, and the person’s timeline has every step once and in order', async () => {
  const setup = await newFlowSetup()
  const { flow, eventId } = await wholeWay(setup)
  const { events } = await get<{ events: { outcomes: object[] }[] }>(
    setup,
    `/events?event_id=${eventId}`,
  )
  const [first, second] = await deliveryRows(setup.productId)
  expect(events[0]?.outcomes).toEqual([
    {
      result: 'matched',
      flow_id: flow.id,
      flow_name: 'Cart reminder',
      deliveries: [
        { id: first?.id, status: 'sent' },
        { id: second?.id, status: 'skipped' },
      ],
    },
  ])

  // The order at one moment is the order it happened in, also across pages.
  const words = (item: Item) =>
    item.type === 'flow'
      ? item.moment
      : (item.delivery?.flow_step_id ?? item.type)
  const whole = [
    { what: 'left', reason: null },
    's6',
    { what: 'waited', seconds: 3600 },
    's2',
    {
      what: 'checked',
      conditions: [{ path: 'traits.plan', op: 'eq', value: 'pro' }],
      held: false,
    },
    { what: 'waited', seconds: 60 },
    { what: 'entered' },
    'event',
  ]
  const page = await get<Page>(setup, '/users/u_1/timeline')
  expect(page.items.map(words)).toEqual(whole)
  expect(page.items[0]).toMatchObject({
    type: 'flow',
    flow_id: flow.id,
    flow_name: 'Cart reminder',
    flow_deleted: false,
  })

  // 47 later events: the first page ends between two items of one moment.
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 47)
     INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     SELECT ?1, 'later.' || i, 'opened', 'u_1', ?2, ?2, '{}' FROM n`,
  )
    .bind(setup.productId, Date.now() + 24 * hour)
    .run()
  const items: Item[] = []
  let before: string | null = ''
  while (before !== null) {
    const next: Page = await get(
      setup,
      `/users/u_1/timeline?before=${encodeURIComponent(before)}`.replace(
        /\?before=$/,
        '',
      ),
    )
    items.push(...next.items)
    before = next.next_before
  }
  expect(items.map(words).slice(47)).toEqual(whole)
  // What happened stays readable with flows switched off.
  const { items: shown } = await get<Page>(setup, '/users/u_1/timeline', off)
  expect(shown.map((item) => item.type)).toContain('flow')
})

it('11.2: the timeline says why a person left', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, flowOf([wait('s1', 3600)]))
  await enter(setup, 'u_1')
  await enter(setup, 'u_2')
  await pump(setup)
  await enter(setup, 'u_1', 'order_paid')
  await pump(setup)
  await turnOff(setup, flow.id)
  const lastOf = async (userId: string) =>
    (await get<Page>(setup, `/users/${userId}/timeline`)).items.find(
      (item) => item.type === 'flow',
    )?.moment
  expect(await lastOf('u_1')).toEqual({
    what: 'left',
    reason: 'exit_event_happened',
  })
  expect(await lastOf('u_2')).toEqual({ what: 'left', reason: 'flow_off' })
})

it('11.2: a flow alone finishes steps 3 to 5 of Home, and with flows switched off it does not count', async () => {
  const setup = await newFlowSetup()
  const stand = async (vars = {}) => {
    const status = await get<Awaited<ReturnType<typeof statusOf>>>(
      setup,
      '/status',
      vars,
    )
    const steps = status.steps.slice(2)
    return {
      done: steps.map((step) => step.done),
      actions: steps.map((step) => step.next?.action?.path ?? null),
      sample: status.can_send_sample,
    }
  }
  // Without a message in it, a flow is not a message written.
  const flow = await createFlowOk(setup, flowOf([wait('s1')]))
  expect(await stand()).toEqual({
    done: [false, false, false],
    actions: ['rules/new', null, null],
    sample: true,
  })
  await flowCall(setup, 'PATCH', `/${flow.id}`, {
    draft: flowOf([message('s1', setup.channelId)]),
  })
  const open = `flows/${flow.id}`
  expect(await stand()).toEqual({
    done: [true, false, false],
    actions: [null, `${open}?step=%3Atest`, open],
    sample: true,
  })
  await env.DB.prepare('UPDATE flows SET tested_at = 5 WHERE id = ?1')
    .bind(flow.id)
    .run()
  expect((await stand()).done).toEqual([true, true, false])
  await flowCall(setup, 'POST', `/${flow.id}/publish`, {})
  expect(await stand()).toMatchObject({
    done: [true, true, true],
    sample: false,
  })
  expect(await stand(off)).toMatchObject({
    done: [false, false, false],
    sample: true,
  })
})

it('11.2: Needs attention covers flows: a broken or removed channel, an event that stays away, and messages that stop', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  const open = `flows/${flow.id}`
  await enter(setup)
  await pump(setup)
  const problems = async (vars = {}) =>
    (
      await get<Awaited<ReturnType<typeof statusOf>>>(setup, '/status', vars)
    ).problems.map(({ code, text, action }) => [code, text, action.path])
  expect(await problems()).toEqual([])

  const aged = (days: number) =>
    env.DB.prepare(
      'UPDATE event_names SET last_seen_at = ?2 WHERE product_id = ?1',
    )
      .bind(setup.productId, Date.now() - days * 24 * hour - minute)
      .run()
  await aged(8)
  expect(await problems()).toEqual([
    [
      'event_silent',
      '"Cart reminder" is on, but the last cart_abandoned arrived 8 days ago.',
      open,
    ],
  ])
  expect(await problems(off)).toEqual([])
  await aged(0)

  const addSkipped = (
    reason: string,
    count: number,
    stepId = 's1',
    missing = 'user.traits.first_name',
  ) =>
    env.DB.batch(
      Array.from({ length: count }, (_, index) =>
        env.DB.prepare(
          `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, reason,
             last_error, created_at, updated_at, flow_run_id, flow_step_id)
           VALUES (?1, ?2, ?3, ?1, 'u_1', ?4, 'skipped', ?5, ?8, ?6, ?6, 'run_x', ?7)`,
        ).bind(
          `dlv_${reason}_${stepId}_${missing}_${index}`,
          setup.productId,
          flow.id,
          setup.channelId,
          reason,
          Date.now() - minute,
          stepId,
          missing,
        ),
      ),
    )
  // The person did what ends the flow: that is no fault.
  await addSkipped('exit_event_happened', 20)
  expect(await problems()).toEqual([])
  // The link opens the step most of them are from, also when they miss
  // different variables there and another step has more of one variable.
  await addSkipped('missing_variable', 6)
  await addSkipped('missing_variable', 6, 's1', 'user.traits.city')
  await addSkipped('missing_variable', 8, 's9')
  const [stopped, ...rest] = await problems()
  expect(rest).toEqual([])
  expect(stopped).toEqual([
    'messages_stopped',
    expect.stringMatching(/^"Cart reminder": 20 of 41 messages were skipped/),
    `${open}?step=s1`,
  ])
  // No link to a screen that is not there.
  expect((await problems(off))[0]?.[2]).toBe(
    `messages?status=skipped&rule_id=${flow.id}`,
  )

  await env.DB.prepare(
    "UPDATE channels SET status = 'error', status_reason = 'token expired' WHERE id = ?1",
  )
    .bind(setup.channelId)
    .run()
  expect((await problems())[0]?.[1]).toMatch(/"Cart reminder" cannot send\.$/)
  expect((await problems(off))[0]?.[1]).not.toContain('Cart reminder')
  await removeChannel(setup, setup.channelId)
  expect((await problems())[0]).toEqual([
    'flow_channel_removed',
    '"Cart reminder" cannot send: its channel was removed.',
    open,
  ])
})

it('11.2: the agent tools tell a flow’s message from a rule’s', async () => {
  const setup = await newFlowSetup()
  const { flow, eventId } = await wholeWay(setup)
  const mcp = await mcpFor(setup)
  const list = await mcp.tool('list_messages', { rule_id: flow.id })
  expect(list.json.messages).toMatchObject([
    {
      rule_id: null,
      flow_id: flow.id,
      rule_name: 'Cart reminder',
      fix: { url: expect.stringMatching(`/flows/${flow.id}\\?step=s6$`) },
    },
    { rule_id: null, flow_id: flow.id, fix: null },
  ])
  const explained = await mcp.tool('explain', { id: eventId })
  expect(explained.json.rules).toMatchObject([
    {
      flow_id: flow.id,
      sentence: 'Cart reminder: started.',
      messages: [{ message_status: 'sent' }, { message_status: 'skipped' }],
    },
  ])
  const person = await mcp.tool('get_person', { user_id: 'u_1' })
  expect(
    (person.json.timeline as { type: string; sentence?: string }[]).flatMap(
      (item) => (item.type === 'flow' ? [item.sentence] : []),
    ),
  ).toEqual([
    'Came to the end of the flow.',
    'Waited 1 hour.',
    'Checked "traits.plan is "pro"": no.',
    'Waited 1 minute.',
    'Entered the flow.',
  ])
})
