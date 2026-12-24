import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { channelsPath } from './channels'
import { fakeCalls } from './fixtures/fake-channel'
import { createFlowOk, end, flowCall, type Problem, wait } from './flows'
import { consume, track } from './ingest'
import { productRows } from './retention'
import { newWebhookSetup, type Setup } from './rules'

/** KWIK-2174 8.3: Test walks the draft for one event, waits skipped, and sends nothing. */

afterEach(() => {
  vi.unstubAllGlobals()
  fakeCalls.length = 0
})

type Stop = { code: string; sentence: string }

type Tried = {
  user: { id: string }
  stops: Stop[]
  path: {
    step_id: string
    type: string
    took?: string
    checks?: { holds: boolean; sentence: string | null }[]
    fields?: { key: string; value: string | null }[]
    stops?: Stop[]
  }[]
  tested_at: string
}

const hourMs = 60 * 60 * 1000

async function arrive(setup: Setup, body: Record<string, unknown>) {
  await track(setup, { event: 'cart_abandoned', user_id: 'u_1', ...body })
  await consume(setup.queue.take(), setup.env)
}

async function testOk(setup: Setup, flowId: string, eventId: string) {
  const response = await flowCall(setup, 'POST', `/${flowId}/test`, {
    event_id: eventId,
  })
  expect(response.status).toBe(200)
  return (await response.json()) as Tried
}

function message(id: string, channel_id: string, text: string) {
  return { id, type: 'message', channel_id, message: { text } }
}

/** What a reader sees of a path: the step, the side taken, the text. */
function told({ path }: Tried) {
  return path.map((step) =>
    [step.step_id, step.took, step.fields?.[0]?.value].filter(
      (part) => part !== undefined,
    ),
  )
}

function reminder(channelId: string) {
  return {
    trigger: {
      event: 'cart_abandoned',
      conditions: [{ path: 'properties.total', op: 'gte', value: 500 }],
    },
    exit_events: ['order_paid'],
    steps: [
      wait('s1', 3600),
      {
        id: 's2',
        type: 'condition',
        all: [
          { event: 'app_opened', op: 'not_happened' },
          { path: 'traits.plan', op: 'eq', value: 'pro' },
        ],
        yes: [message('s3', channelId, 'Pro {{ user.traits.first_name }}')],
        no: [
          message('s4', channelId, 'Total {{ event.properties.total }}'),
          end('s5'),
        ],
      },
      message('s6', channelId, 'Last call'),
    ],
  }
}

it('8.3: both paths of a condition, each message filled in, and only tested_at stored', async () => {
  const setup = await newWebhookSetup()
  await arrive(setup, {
    event_id: 'pro',
    properties: { total: 900 },
    traits: { plan: 'pro', first_name: 'Asha' },
  })
  await arrive(setup, {
    event_id: 'free',
    user_id: 'u_2',
    properties: { total: 700 },
  })
  const flow = await createFlowOk(setup, reminder(setup.channelId))
  const before = await productRows(setup.productId)

  const yes = await testOk(setup, flow.id, 'pro')
  expect(yes.stops).toEqual([])
  expect(told(yes)).toEqual([
    ['s1'],
    ['s2', 'yes'],
    ['s3', 'Pro Asha'],
    // After a condition the path goes on with the next step outside it.
    ['s6', 'Last call'],
  ])
  const no = await testOk(setup, flow.id, 'free')
  expect(told(no)).toEqual([
    ['s1'],
    ['s2', 'no'],
    ['s4', 'Total 700'],
    // `end` ends the whole flow.
    ['s5'],
  ])
  expect(no.path[1]?.checks).toEqual([
    { holds: true, sentence: null },
    { holds: false, sentence: 'traits.plan was not set, needs "pro".' },
  ])

  // Nothing went out, and nothing but the time of the last Test was written.
  expect(setup.receiver.received).toEqual([])
  expect(setup.sends.sent).toEqual([])
  expect(setup.queue.sent).toEqual([])
  const after = await productRows(setup.productId)
  expect(after.flows).toEqual([
    { ...before.flows?.[0], tested_at: Date.parse(no.tested_at) },
  ])
  expect({ ...after, flows: null }).toEqual({ ...before, flows: null })

  // A new name leaves the Test; another draft does not.
  const patch = async (body: object) =>
    (await flowCall(setup, 'PATCH', `/${flow.id}`, body)).json()
  expect(await patch({ name: 'New name' })).toMatchObject({
    flow: { tested_at: no.tested_at },
  })
  const edited = reminder(setup.channelId)
  edited.steps.pop()
  expect(await patch({ draft: edited })).toMatchObject({
    flow: { tested_at: null },
  })
})

it('8.3: "since entering" and exit events count from when the event happened', async () => {
  const setup = await newWebhookSetup()
  const now = Date.now()
  const at = (hoursAgo: number) =>
    new Date(now - hoursAgo * hourMs).toISOString()
  await arrive(setup, {
    event_id: 'cart',
    occurred_at: at(2),
    properties: { total: 900 },
    traits: { plan: 'pro', first_name: 'Asha' },
  })
  // Both happened before the cart and arrive after it.
  await arrive(setup, { event: 'app_opened', occurred_at: at(3) })
  await arrive(setup, { event: 'order_paid', occurred_at: at(3) })
  const flow = await createFlowOk(setup, reminder(setup.channelId))
  const first = await testOk(setup, flow.id, 'cart')
  expect(first.stops).toEqual([])
  expect(first.path[1]).toMatchObject({ took: 'yes' })

  await arrive(setup, { event: 'app_opened', occurred_at: at(1) })
  await arrive(setup, { event: 'order_paid', occurred_at: at(1) })
  const second = await testOk(setup, flow.id, 'cart')
  expect(second.path[1]).toMatchObject({
    took: 'no',
    checks: [
      { holds: false, sentence: 'app_opened happened since this event.' },
      { holds: true },
    ],
  })
  expect(second.stops).toMatchObject([
    {
      code: 'exit_event_happened',
      sentence: expect.stringContaining('order_paid'),
    },
  ])
})

it('8.3: Test names what would be skipped, and goes on to the next step', async () => {
  const setup = await newWebhookSetup()
  const connected = await call('POST', channelsPath(setup.productId), {
    session: setup.session,
    body: {
      kind: 'fake',
      name: 'Fake',
      config: { account: 'Acme', token: 'good' },
    },
  })
  const { channel } = (await connected.json()) as { channel: { id: string } }
  await arrive(setup, { event_id: 'e1', properties: { total: 200 } })
  await env.DB.prepare(
    `INSERT INTO suppressions (product_id, medium, user_id, source, created_at)
     VALUES (?, 'fake', 'u_1', 'dashboard', ?)`,
  )
    .bind(setup.productId, Date.now())
    .run()
  fakeCalls.length = 0
  const flow = await createFlowOk(setup, {
    ...reminder(setup.channelId),
    steps: [
      {
        id: 's1',
        type: 'message',
        channel_id: channel.id,
        message: { outcome: 'sent' },
      },
      message('s2', setup.channelId, 'Hi {{ user.traits.first_name }}'),
      message('s3', setup.channelId, 'Bye'),
    ],
  })
  const tried = await testOk(setup, flow.id, 'e1')
  expect(tried.stops).toMatchObject([
    {
      code: 'condition_failed',
      sentence: 'properties.total was 200, needs at least 500.',
    },
  ])
  expect(
    tried.path.map((step) => step.stops?.map((stop) => stop.code)),
  ).toEqual([['no_address', 'unsubscribed'], ['missing_variable'], []])
  expect(fakeCalls).toEqual([])
})

it('8.3: Test refuses a draft with problems, listing them, and an event of another name', async () => {
  const setup = await newWebhookSetup()
  await arrive(setup, { event: 'other', event_id: 'e1' })
  const test = (flowId: string, event_id: string) =>
    flowCall(setup, 'POST', `/${flowId}/test`, { event_id })

  const gaps = await createFlowOk(setup, {
    trigger: { event: 'cart_abandoned' },
    steps: [wait('s1', null), { id: 's2', type: 'message' }],
  })
  const refused = await test(gaps.id, 'e1')
  expect(refused.status).toBe(409)
  const { error } = (await refused.json()) as {
    error: { code: string; problems: Problem[] }
  }
  expect(error.code).toBe('flow_has_problems')
  expect(error.problems.map((p) => p.step_id)).toEqual(['s1', 's2'])

  const whole = await createFlowOk(setup, reminder(setup.channelId))
  for (const eventId of ['e1', 'nothing']) {
    const response = await test(whole.id, eventId)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_event_id' },
    })
  }
  const { flows } = await productRows(setup.productId)
  expect(flows?.map((row) => row.tested_at)).toEqual([null, null])
})
