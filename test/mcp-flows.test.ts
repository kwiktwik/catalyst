import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { connectWebhookOk } from './channels'
import {
  createFlowOk,
  end,
  flowCall,
  flowMessages,
  flowOf,
  flowsOn,
  liveFlow,
  message,
  newFlowSetup,
  onlyRun,
  pump,
  republish,
  runRows,
  textsSent,
  tickPump,
  turnOff,
  wait,
} from './flows'
import { connectMcp, createAgentKeyOk, type Mcp } from './mcp'
import { productRows } from './retention'
import { createRuleOk, type Setup } from './rules'
import { identifyOk } from './unsubscribe'
import { trackOk } from './waits'

/** KWIK-2179: flows for agents. Access, other products and the filter are in the other `mcp-*` tests. */

afterEach(() => {
  vi.unstubAllGlobals()
})

let setup: Setup
let mcp: Mcp
let secret: string

beforeEach(async () => {
  setup = await newFlowSetup()
  secret = (await createAgentKeyOk(setup, 'build')).secret
  mcp = await connectMcp(secret)
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
})

type Json = Record<string, unknown>
type Told = {
  step_id: string | null
  field: string
  message: string
  fix: string
}

const enter = (userId = 'u_1', extra: object = {}) =>
  trackOk(setup, { event: 'cart_abandoned', user_id: userId, ...extra })

const steps = () => [wait('w1', 3600), message('m1', setup.channelId)]

function create(definition: unknown, requestId = 'cart-1') {
  return mcp.tool('create_flow', {
    request_id: requestId,
    name: 'Cart reminder',
    definition,
  })
}

const flowIn = (json: Json) =>
  json.flow as Json & { flow_id: string; revision: number }

function approvalPath(id: unknown, decision = '') {
  return `/api/products/${setup.productId}/approvals/${id}${decision}`
}

async function approvalPage(id: unknown) {
  const response = await call('GET', approvalPath(id), {
    session: setup.session,
  })
  expect(response.status).toBe(200)
  return (await response.json()) as { approval: Json; flow: Json }
}

function approve(id: unknown, workerEnv?: Cloudflare.Env) {
  return call('POST', approvalPath(id, '/approve'), {
    session: setup.session,
    env: workerEnv,
  })
}

const allFlows = async () => (await productRows(setup.productId)).flows ?? []

it('13.1, 13.2: an agent writes, tests and corrects a flow, and only a person’s yes turns it on', async () => {
  await enter()
  await pump(setup)
  const created = await create(
    flowOf([
      wait('w1', 3600),
      message('m1', setup.channelId, 'Hi {{ user.traits.first_name }}'),
      wait('w2', 86_400),
      {
        id: 'c1',
        type: 'condition',
        all: [{ path: 'traits.plan', op: 'eq', value: 'pro' }],
        yes: [end('e1')],
        no: [message('m2', setup.channelId, 'Last one')],
      },
    ]),
  )
  expect(created.json).toMatchObject({
    status: 'done',
    problems: [],
    flow: { status: 'draft', live_version: null, revision: 1 },
  })
  const { flow_id } = flowIn(created.json)

  const tested = await mcp.tool('test_flow', { flow_id })
  expect(tested.json).toMatchObject({
    would_start: true,
    event: { user_id: 'u_1' },
    path: [
      { step_id: 'w1', type: 'wait', seconds: 3600 },
      {
        step_id: 'm1',
        would_send: true,
        customer_data: { fields: [{ value: 'Hi Asha' }] },
      },
      { step_id: 'w2' },
      { step_id: 'c1', took: 'no' },
      { step_id: 'm2', customer_data: { fields: [{ value: 'Last one' }] } },
    ],
    customer_data: { traits: { first_name: 'Asha' } },
  })

  const asked = await mcp.tool('publish_flow', { flow_id, revision: 1 })
  expect(asked.json).toMatchObject({
    status: 'needs_approval',
    asks_to: 'turn on the flow "Cart reminder"',
    approval_url: expect.stringContaining('/approvals/apr_'),
  })
  // Nothing is on, and nobody got anything.
  await enter()
  await pump(setup)
  expect(await runRows(setup.productId)).toEqual([])
  expect(setup.receiver.received).toEqual([])

  const id = asked.json.approval_id
  const { approval, flow } = await approvalPage(id)
  expect(approval).toMatchObject({ status: 'pending', button: 'Turn on' })
  expect(flow).toMatchObject({
    live: null,
    next: { trigger: { event: 'cart_abandoned' } },
    reach: { arrived: 2, people: 1 },
    most_messages: 2,
    event: { user_id: 'u_1' },
    messages: [
      { step_id: 'm1', fields: [{ value: 'Hi Asha' }] },
      { step_id: 'm2', fields: [{ value: 'Last one' }] },
    ],
    problem: null,
  })
  expect((await approve(id)).status).toBe(200)
  const done = await mcp.tool('get_approval', { approval_id: id })
  expect(done.json).toMatchObject({
    status: 'done',
    result: { flow_id, flow_status: 'on', live_version: 1 },
  })
  await enter()
  await pump(setup)
  expect(await onlyRun(setup.productId)).toMatchObject({ flow_id })

  // On with nothing new in the draft: there is nothing to ask.
  const { revision } = flowIn((await mcp.tool('get_flow', { flow_id })).json)
  const again = await mcp.tool('publish_flow', { flow_id, revision })
  expect(again.json).toMatchObject({ status: 'done', flow: { status: 'on' } })
})

it('13.2: changes to a live flow stay in the draft, and the approval holds both versions', async () => {
  const live = await liveFlow(setup, flowOf(steps()), 'Cart')
  await enter()
  await pump(setup)
  const input = { flow_id: live.id, revision: live.revision }
  const changed = await mcp.tool('update_flow', {
    ...input,
    definition: flowOf([
      wait('w1', 7200),
      message('m1', setup.channelId, 'New words'),
    ]),
  })
  expect(changed.json).toMatchObject({
    status: 'done',
    flow: { status: 'on', live_version: 1, unpublished_changes: true },
  })
  expect((await mcp.tool('get_flow', { flow_id: live.id })).json).toMatchObject(
    {
      flow: {
        definition: { steps: [{ seconds: 7200 }, {}] },
        live_definition: { steps: [{ seconds: 3600 }, {}] },
      },
    },
  )
  // Read before the change, so what the agent saw is not what is there.
  const stale = await mcp.tool('publish_flow', input)
  expect(stale.json).toMatchObject({ error: { code: 'changed' } })

  const { revision } = flowIn(changed.json)
  const asked = await mcp.tool('publish_flow', {
    flow_id: live.id,
    revision,
    people: 'stop',
  })
  expect(asked.json.asks_to).toBe(
    'publish changes to the flow "Cart", which is on',
  )
  const { approval, flow } = await approvalPage(asked.json.approval_id)
  expect(approval).toMatchObject({ button: 'Publish changes' })
  expect(flow).toMatchObject({
    flow: { people_inside: 1 },
    live: { number: 1, definition: { steps: [{ seconds: 3600 }, {}] } },
    next: { steps: [{ seconds: 7200 }, {}] },
    people: 'stop',
  })
  // A person edits it meanwhile: this is no longer what the agent asked for.
  await flowCall(setup, 'PATCH', `/${live.id}`, { name: 'Renamed' })
  expect((await approve(asked.json.approval_id)).status).toBe(409)

  const fresh = await mcp.tool('publish_flow', {
    flow_id: live.id,
    revision: revision + 1,
    people: 'stop',
  })
  expect((await approve(fresh.json.approval_id)).status).toBe(200)
  expect(await onlyRun(setup.productId)).toMatchObject({
    status: 'ended',
    exit_reason: 'version_stopped',
  })
})

it('13.3: every problem of a definition comes at once, with its step and how to fix it', async () => {
  // Kept as a draft: only gaps and wrong values.
  const gaps = await create({
    trigger: {
      event: '',
      conditions: [{ path: 'total', op: 'eq', value: 1 }],
    },
    exit_events: ['order_paid', 'order_paid'],
    steps: [
      wait('w1', 0),
      { ...message('m1', 'ch_nope') },
      { id: 'c1', type: 'condition', all: [], yes: [wait('w2', null)], no: [] },
    ],
  })
  expect(gaps.json.status).toBe('done')
  const problems = gaps.json.problems as Told[]
  expect(problems.map(({ step_id, field }) => [step_id, field])).toEqual([
    [null, 'trigger.event'],
    [null, 'trigger.conditions.0'],
    ['w1', 'seconds'],
    ['m1', 'channel_id'],
    ['c1', 'all'],
    ['w2', 'seconds'],
    [null, 'exit_events.1'],
  ])
  for (const { message, fix } of problems) {
    expect(message).toMatch(/\.$/)
    expect(fix).toMatch(/\.$/)
  }
  expect(gaps.json.next_step).toContain('update_flow')
  const { flow_id, revision } = flowIn(gaps.json)
  for (const [name, input] of [
    ['test_flow', { flow_id }],
    ['publish_flow', { flow_id, revision }],
  ] as const) {
    const refused = await mcp.tool(name, input)
    expect(refused.json, name).toMatchObject({
      error: { code: 'flow_has_problems', problems },
    })
  }

  // Not stored at all: what cannot be read, together with everything else.
  const broken = {
    trigger: 'cart_abandoned',
    entry: 'sometimes',
    steps: [
      { type: 'wait', seconds: 'an hour' },
      { id: 'm1', type: 'sms' },
      wait('m1', 0),
      { id: 'c1', type: 'condition', all: 'x', yes: [message('m2', 'ch_no')] },
    ],
  }
  const before = await allFlows()
  for (const [name, input] of [
    ['create_flow', { request_id: 'two', name: 'Two' }],
    ['update_flow', { flow_id, revision }],
  ] as const) {
    const { json, isError } = await mcp.tool(name, {
      ...input,
      definition: broken,
    })
    expect(isError, name).toBe(true)
    const { error } = json as { error: { code: string; problems: Told[] } }
    const told = error.problems.map(({ step_id, field }) => [step_id, field])
    for (const one of [
      [null, 'trigger'],
      [null, 'entry'],
      [null, 'steps.0.id'],
      ['m1', 'type'],
      ['m1', 'id'],
      ['c1', 'all'],
      ['m2', 'channel_id'],
    ]) {
      expect(told, name).toContainEqual(one)
    }
    expect(new Set(told.map(String)).size, name).toBe(told.length)
    expect(error.problems.every(({ fix }) => fix.endsWith('.'))).toBe(true)
  }
  expect(await allFlows()).toEqual(before)
})

it('13.1: get_guide has the format, and its example passes every check on the product’s own channel', async () => {
  const { json } = await mcp.tool('get_guide', { step: 'flows' })
  const guide = String(json.guide)
  const example = JSON.parse(
    guide.slice(guide.indexOf('\n{\n'), guide.lastIndexOf('\n}\n') + 2),
  )
  expect(example.steps[1].channel_id).toBe(setup.channelId)
  const created = await create(example)
  expect(created.json).toMatchObject({ problems: [], warnings: [] })
  const { flow_id, revision } = flowIn(created.json)
  const asked = await mcp.tool('publish_flow', { flow_id, revision })
  expect(asked.json.status).toBe('needs_approval')
})

it('the same request_id gives the first flow, one after the other and at once', async () => {
  const answers = await Promise.all(
    [1, 2, 3].map(() => create(flowOf(steps()))),
  )
  answers.push(await create(flowOf([]), 'cart-1'))
  const ids = answers.map(({ json }) => flowIn(json).flow_id)
  expect(new Set(ids).size).toBe(1)
  expect(answers.at(-1)?.json).toMatchObject({ problems: [] })
  expect(await allFlows()).toHaveLength(1)
  await flowCall(setup, 'DELETE', `/${ids[0]}`)
  expect((await create(flowOf(steps()))).json).toMatchObject({
    error: { code: 'request_used' },
  })
})

it.each([
  ['stop', 'off', 0],
  ['finish', 'finishing', 1],
] as const)(
  '13.1: turn_off_flow with "%s" leaves the flow %s, and sends %i more message',
  async (people, status, more) => {
    const live = await liveFlow(setup, flowOf(steps()))
    await enter()
    await pump(setup)
    const off = await mcp.tool('turn_off_flow', { flow_id: live.id, people })
    expect(off.json).toMatchObject({ status: 'done', flow: { status } })
    // Nobody new, either way.
    await enter('u_2')
    await pump(setup)
    expect(await runRows(setup.productId)).toHaveLength(1)
    await tickPump(setup, Date.now() + 2 * 3600 * 1000)
    expect(textsSent(setup)).toHaveLength(more)
    expect(await flowMessages(setup.productId)).toHaveLength(more)
  },
)

it('13.1: turn_off_flow needs the choice', async () => {
  const live = await liveFlow(setup, flowOf(steps()))
  const { json } = await mcp.tool('turn_off_flow', { flow_id: live.id })
  expect(json).toMatchObject({ error: { code: 'invalid_people' } })
  expect((await mcp.tool('get_flow', { flow_id: live.id })).json).toMatchObject(
    { flow: { status: 'on' } },
  )
})

it('13.1: who is inside, and taking one person out', async () => {
  const live = await liveFlow(setup, flowOf(steps()))
  const flow_id = live.id
  await enter()
  await enter('u_2')
  await pump(setup)
  expect((await mcp.tool('list_flow_people', { flow_id })).json).toMatchObject({
    entered: 2,
    steps: [{ step_id: 'w1', waiting: 2 }, { step_id: 'm1' }],
  })
  const at = async () => {
    const { json } = await mcp.tool('list_flow_people', {
      flow_id,
      step_id: 'w1',
    })
    return (json.people as { user_id: string }[]).map((one) => one.user_id)
  }
  expect((await at()).sort()).toEqual(['u_1', 'u_2'])
  const nowhere = await mcp.tool('list_flow_people', {
    flow_id,
    step_id: 'w9',
  })
  expect(nowhere.json).toMatchObject({ error: { code: 'not_found' } })
  expect((await mcp.tool('get_person', { user_id: 'u_1' })).json).toMatchObject(
    { in_flows: [{ flow_id, at: [{ step_id: 'w1' }] }] },
  )

  const input = { flow_id, user_id: 'u_1' }
  const gone = await mcp.tool('remove_person_from_flow', input)
  expect(gone.json).toMatchObject({ status: 'done', removed: true })
  expect(await at()).toEqual(['u_2'])
  const again = await mcp.tool('remove_person_from_flow', input)
  expect(again.json).toMatchObject({ removed: false })
})

it('13.1: convert_rule makes a draft and leaves the rule as it is', async () => {
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'From the rule' },
    wait_seconds: 60,
    enabled: true,
  })
  const input = { rule_id: rule.id }
  const first = await mcp.tool('convert_rule', input)
  expect(first.json).toMatchObject({
    made: true,
    flow: { status: 'draft', replaces: { id: rule.id, retired: false } },
  })
  const { flow_id, revision } = flowIn(first.json)
  expect((await mcp.tool('convert_rule', input)).json).toMatchObject({
    made: false,
    flow: { flow_id },
  })
  expect((await mcp.tool('get_rule', input)).json).toMatchObject({
    rule: { enabled: true },
  })

  const asked = await mcp.tool('publish_flow', { flow_id, revision })
  expect((await approve(asked.json.approval_id)).status).toBe(200)
  const now = await mcp.tool('get_rule', input)
  expect(now.json).toMatchObject({
    error: { code: 'rule_converted' },
    next_step: expect.stringContaining(flow_id),
  })
})

it('13.1: a flow is deleted once a person approves it', async () => {
  const live = await liveFlow(setup, flowOf(steps()), 'Cart')
  await enter()
  await pump(setup)
  const asked = await mcp.tool('delete_flow', {
    flow_id: live.id,
    revision: live.revision,
  })
  expect(asked.json.asks_to).toBe('delete the flow "Cart"')
  const { flow } = await approvalPage(asked.json.approval_id)
  expect(flow).toMatchObject({
    flow: { people_inside: 1 },
    next: { trigger: { event: 'cart_abandoned' } },
  })
  expect(await onlyRun(setup.productId)).toMatchObject({ status: 'active' })
  expect((await approve(asked.json.approval_id)).status).toBe(200)
  expect((await mcp.tool('get_flow', { flow_id: live.id })).json).toMatchObject(
    { error: { code: 'not_found' } },
  )
  expect(await onlyRun(setup.productId)).toMatchObject({
    exit_reason: 'flow_off',
  })
})

it('KWIK-2165: the page for removing a channel names each live rule and flow that stops', async () => {
  const { productId, channelId, session } = setup
  const other = (await connectWebhookOk(session, productId)).id
  const through = (id: string) => flowOf([wait('w1', 3600), message('m1', id)])
  await createRuleOk(setup, {
    name: 'Rule',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi' },
  })
  await liveFlow(
    setup,
    flowOf([
      {
        id: 'c1',
        type: 'condition',
        all: [{ path: 'properties.total', op: 'exists' }],
        yes: [message('m1', channelId)],
        no: [],
      },
    ]),
    'Inside a condition',
  )
  const moved = await liveFlow(setup, through(channelId), 'Older version')
  const finishing = await liveFlow(setup, through(channelId), 'Finishing')
  const left = await liveFlow(setup, through(channelId), 'Nobody inside')
  await enter()
  await pump(setup)
  await republish(setup, moved.id, through(other))
  await turnOff(setup, finishing.id, 'finish')
  await turnOff(setup, left.id, 'stop')
  await liveFlow(setup, through(other), 'Other channel')
  await createFlowOk(setup, through(channelId), 'Draft')
  const gone = await liveFlow(setup, through(channelId), 'Deleted')
  await flowCall(setup, 'DELETE', `/${gone.id}`)

  const asked = await mcp.tool('remove_channel', {
    channel_id: channelId,
    revision: 1,
  })
  const page = async (workerEnv: Cloudflare.Env) => {
    const response = await call('GET', approvalPath(asked.json.approval_id), {
      session,
      env: workerEnv,
    })
    return ((await response.json()) as { channel: Json }).channel
  }
  expect(await page(flowsOn)).toMatchObject({
    live_rules: ['Rule'],
    live_flows: ['Inside a condition', 'Older version', 'Finishing'],
  })
  // With flows switched off they send nothing anyway.
  expect(await page({ ...flowsOn, PREVIEW_FEATURES: '' })).toMatchObject({
    live_rules: ['Rule'],
    live_flows: [],
  })
})

it('G4: with flows off there are no tools for them, and a waiting request turns nothing on', async () => {
  const flow = await createFlowOk(setup, flowOf(steps()))
  const asked = await mcp.tool('publish_flow', {
    flow_id: flow.id,
    revision: flow.revision,
  })
  const off = { ...flowsOn, PREVIEW_FEATURES: '' }
  const without = await connectMcp(secret, off)
  const { tools } = await without.client.listTools()
  expect(tools.filter(({ name }) => name.includes('flow'))).toEqual([])
  expect(tools.map(({ name }) => name)).not.toContain('convert_rule')
  const llms = await (await call('GET', '/llms.txt', { env: off })).text()
  expect(llms).toContain('create_rule')
  expect(llms).not.toContain('create_flow')
  expect(llms).not.toContain('"flows"')
  const guideTool = tools.find(({ name }) => name === 'get_guide')
  expect(JSON.stringify(guideTool)).not.toContain('flow')
  const guide = await without.tool('get_guide', { step: 'flows' })
  expect(guide.json).toMatchObject({ error: { code: 'invalid_step' } })

  const refused = await approve(asked.json.approval_id, off)
  expect(await refused.json()).toMatchObject({ error: { code: 'flows_off' } })
  const row = await env.DB.prepare('SELECT status FROM flows WHERE id = ?1')
    .bind(flow.id)
    .first()
  expect(row).toEqual({ status: 'draft' })
  // It still waits, for when they are back.
  expect((await approve(asked.json.approval_id)).status).toBe(200)
})
