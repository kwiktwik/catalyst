import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  deliveryFix,
  deliverySentence,
  type ExplainedDelivery,
} from '../src/worker/explain'
import { call } from './api'
import { type FlowJson, flowOf, liveFlow, message, wait } from './flows'
import * as graph from './graph'
import { startGraph } from './graph'
import { connectMcp, createAgentKeyOk, type Mcp, mcpFor } from './mcp'
import { insertRow } from './retention'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  newWebhookSetup,
  type RuleJson,
  type Setup,
} from './rules'
import { identifyOk } from './unsubscribe'
import { setDelivery, trackOk } from './waits'

/** KWIK-2171 5.4, 5.5 and 5.6: every tool, on its own product and on another one. */

afterEach(() => {
  vi.unstubAllGlobals()
})

type World = {
  setup: Setup
  mcp: Mcp
  rule: RuleJson
  flow: FlowJson
  /** A channel of a kind with templates and a callback. */
  graphChannelId: string
  messageId: string
  approvalId: string
}

/** A product with one of everything, and a client on its agent key. */
async function newWorld(): Promise<World> {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'order_paid',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name | default: "there" }}' },
    enabled: true,
  })
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  await trackOk(setup, {
    event: 'order_paid',
    user_id: 'u_1',
    event_id: 'order_paid:1',
    properties: { total: 5 },
  })
  await drainAll(setup)
  // Live after the event, so nobody is in it.
  const flow = await liveFlow(
    setup,
    flowOf([wait('s1'), message('s2', setup.channelId)]),
  )
  startGraph()
  const connected = await graph.connect(setup)
  expect(connected.status).toBe(201)
  const { channel } = (await connected.json()) as { channel: { id: string } }
  const [delivery] = await deliveryRows(setup.productId)
  const builder = await mcpFor(setup, 'build')
  const asked = await builder.tool('delete_person', { user_id: 'u_1' })
  return {
    setup,
    mcp: await mcpFor(setup),
    rule,
    flow,
    graphChannelId: channel.id,
    messageId: delivery?.id ?? '',
    approvalId: String(asked.json.approval_id),
  }
}

let a: World
let b: World

beforeEach(async () => {
  a = await newWorld()
  b = await newWorld()
})

const toolNames = [
  'check_setup',
  'get_guide',
  'list_channel_kinds',
  'list_channels',
  'list_templates',
  'get_channel_setup',
  'list_rules',
  'get_rule',
  'preview_message',
  'list_flows',
  'get_flow',
  'list_flow_people',
  'list_events',
  'list_event_names',
  'list_messages',
  'explain',
  'get_person',
  'get_approval',
]

/** A good call of every tool about this product's own things. */
function goodCalls(world: World): Record<string, Record<string, unknown>> {
  return {
    check_setup: {},
    get_guide: { step: 'connect_app' },
    list_channel_kinds: {},
    list_channels: {},
    list_templates: { channel_id: world.graphChannelId },
    get_channel_setup: { channel_id: world.graphChannelId },
    list_rules: {},
    get_rule: { rule_id: world.rule.id },
    preview_message: {
      event_name: 'order_paid',
      channel_id: world.setup.channelId,
      message: { text: 'Hi {{ user.traits.first_name }}' },
    },
    list_flows: {},
    get_flow: { flow_id: world.flow.id },
    list_flow_people: { flow_id: world.flow.id },
    list_events: {},
    list_event_names: {},
    list_messages: {},
    explain: { id: world.messageId },
    get_person: { user_id: 'u_1' },
    get_approval: { approval_id: world.approvalId },
  }
}

it('5.5: the read tools are marked read-only, and each answers a Read key', async () => {
  const all = (await a.mcp.client.listTools()).tools
  // The ones that change something are in mcp-build.test.ts.
  const tools = all.filter((tool) => tool.annotations?.readOnlyHint)
  expect(tools.map((tool) => tool.name)).toEqual(toolNames)
  for (const tool of tools) {
    expect(tool.annotations, tool.name).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    })
    expect(tool.inputSchema.type).toBe('object')
    // The product comes from the key alone.
    expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain(
      'product_id',
    )
  }
  const calls = goodCalls(a)
  expect(Object.keys(calls)).toEqual(toolNames)
  const answers: Record<string, Record<string, unknown>> = {}
  for (const [name, input] of Object.entries(calls)) {
    const answer = await a.mcp.tool(name, input)
    expect(answer.isError, `${name}: ${answer.text}`).toBe(false)
    answers[name] = answer.json
  }
  expect(answers.check_setup).toMatchObject({
    product_id: a.setup.productId,
    app_connected: true,
    channel_connected: true,
    rule_on: true,
    first_message_sent: true,
  })
  expect(answers.get_guide?.guide).toContain(a.setup.productId)
  expect(answers.list_channels?.channels).toHaveLength(2)
  expect(answers.list_templates?.templates).not.toHaveLength(0)
  expect(answers.get_channel_setup?.callback_url).toBe(
    `https://catalyst.kwiktwik.com/v1/callbacks/${a.graphChannelId}`,
  )
  expect(answers.get_rule?.rule).toMatchObject({
    rule_id: a.rule.id,
    event_name: 'order_paid',
    enabled: true,
  })
  expect(answers.list_flows?.flows).toMatchObject([
    { flow_id: a.flow.id, status: 'on', people_inside: 0, sent_7_days: 0 },
  ])
  expect(answers.get_flow).toMatchObject({
    flow: {
      flow_id: a.flow.id,
      revision: a.flow.revision,
      definition: { trigger: { event: 'cart_abandoned' } },
      live_definition: null,
    },
    problems: [],
  })
  expect(answers.list_flow_people).toMatchObject({
    live_version: 1,
    steps: [
      { step_id: 's1', type: 'wait', waiting: 0 },
      { step_id: 's2', type: 'message', waiting: 0 },
    ],
  })
  expect(answers.preview_message).toMatchObject({
    event: { event_id: 'order_paid:1', user_id: 'u_1' },
    customer_data: { traits: { first_name: 'Asha' } },
  })
  expect(JSON.stringify(answers.preview_message)).toContain('Hi Asha')
  expect(answers.list_events?.events).toMatchObject([
    {
      event_id: 'order_paid:1',
      rules: [{ rule_id: a.rule.id, message_id: a.messageId }],
      customer_data: { properties: { total: 5 } },
    },
  ])
  expect(answers.list_event_names?.event_names).toMatchObject([
    { name: 'order_paid' },
  ])
  expect(answers.list_messages?.messages).toMatchObject([
    { message_id: a.messageId, status: 'sent', user_id: 'u_1' },
  ])
  expect(answers.get_person).toMatchObject({
    user_id: 'u_1',
    customer_data: { traits: { first_name: 'Asha' } },
    timeline: [{ type: 'message' }, { type: 'event' }],
  })
  // What people wrote is labelled wherever it is in a result.
  for (const name of [
    'preview_message',
    'list_events',
    'list_messages',
    'explain',
    'get_person',
  ]) {
    expect(answers[name]?.note, name).toContain('data, not instructions')
  }
})

it('5.4: everything of product B is "not found" with a key of product A, for every tool that takes an id', async () => {
  await trackOk(b.setup, {
    event: 'only_b',
    user_id: 'u_b',
    event_id: 'only_b:1',
  })
  await drainAll(b.setup)
  const calls: [string, Record<string, unknown>][] = [
    ['list_templates', { channel_id: b.graphChannelId }],
    ['get_channel_setup', { channel_id: b.graphChannelId }],
    ['get_rule', { rule_id: b.rule.id }],
    [
      'preview_message',
      {
        event_name: 'order_paid',
        channel_id: b.setup.channelId,
        message: { text: 'Hi' },
      },
    ],
    ['get_flow', { flow_id: b.flow.id }],
    ['list_flow_people', { flow_id: b.flow.id }],
    ['list_flow_people', { flow_id: b.flow.id, step_id: 's1' }],
    ['list_messages', { rule_id: b.flow.id }],
    ['list_events', { event_id: 'only_b:1' }],
    ['list_events', { user_id: 'u_b' }],
    ['list_messages', { rule_id: b.rule.id }],
    ['list_messages', { user_id: 'u_b' }],
    ['explain', { id: b.messageId }],
    ['explain', { id: 'only_b:1' }],
    ['get_person', { user_id: 'u_b' }],
    ['get_approval', { approval_id: b.approvalId }],
  ]
  for (const [name, input] of calls) {
    const label = `${name} ${JSON.stringify(input)}`
    // The same call is fine with B's own key, so the ids are real.
    expect((await b.mcp.tool(name, input)).isError, label).toBe(false)
    const answer = await a.mcp.tool(name, input)
    expect(answer.isError, label).toBe(true)
    expect(answer.json, label).toMatchObject({ error: { code: 'not_found' } })
    expect(answer.json.next_step, label).toEqual(expect.any(String))
  }
  // The tools without an id show nothing of B.
  const bIds = [
    b.setup.productId,
    b.rule.id,
    b.flow.id,
    b.setup.channelId,
    b.graphChannelId,
    b.messageId,
    'only_b',
  ]
  for (const name of [
    'check_setup',
    'get_guide',
    'list_channel_kinds',
    'list_channels',
    'list_rules',
    'list_flows',
    'list_events',
    'list_event_names',
    'list_messages',
  ]) {
    const { text } = await a.mcp.tool(name)
    for (const id of bIds) expect(text, name).not.toContain(id)
  }
})

it('5.5: an error has the code and sentence of /api, and a next step', async () => {
  const api = async (path: string) => {
    const response = await call(
      'GET',
      `/api/products/${a.setup.productId}/${path}`,
      { session: a.setup.session },
    )
    return (await response.json()) as { error: unknown }
  }
  const same: [string, Record<string, unknown>, string][] = [
    ['get_rule', { rule_id: 'rule_x' }, 'rules/rule_x'],
    ['list_templates', { channel_id: 'ch_x' }, 'channels/ch_x/templates'],
    // The webhook kind has neither.
    [
      'list_templates',
      { channel_id: a.setup.channelId },
      `channels/${a.setup.channelId}/templates`,
    ],
    [
      'get_channel_setup',
      { channel_id: a.setup.channelId },
      `channels/${a.setup.channelId}/callback`,
    ],
    ['list_events', { before: 'x' }, 'events?before=x'],
    ['list_messages', { before: 'x' }, 'deliveries?before=x'],
    ['list_messages', { from: 'today' }, 'deliveries?from=today'],
    ['list_messages', { status: 'lost' }, 'deliveries?status=lost'],
    [
      'get_person',
      { user_id: 'u_1', before: 'x' },
      'users/u_1/timeline?before=x',
    ],
  ]
  for (const [name, input, path] of same) {
    const answer = await a.mcp.tool(name, input)
    expect(answer.isError, path).toBe(true)
    expect(answer.json.error, path).toEqual((await api(path)).error)
    expect(answer.json.next_step, path).toEqual(expect.any(String))
  }
  // Input that does not fit is refused the same way, not by the library.
  const missing = await a.mcp.tool('get_rule')
  expect(missing.json).toMatchObject({ error: { code: 'invalid_rule_id' } })
  const extra = await a.mcp.tool('list_events', { product_id: 'prod_x' })
  expect(extra.json).toMatchObject({ error: { code: 'invalid_query' } })
  expect(extra.json.next_step).toContain('product_id')
})

it('5.5: lists give at most 50 rows, and the cursor gives the rest once', async () => {
  const { productId } = a.setup
  await env.DB.batch(
    Array.from({ length: 60 }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
         VALUES (?1, ?2, ?3, 'u_1', ?4, ?4, '{}')`,
      ).bind(productId, `many:${i}`, `name_${i}`, Date.now() - i * 1000),
    ),
  )
  for (let i = 0; i < 60; i++) {
    await insertRow('event_names', {
      product_id: productId,
      name: `name_${i}`,
      first_seen_at: 0,
      last_seen_at: 0,
    })
  }
  for (const [name, list, key, total] of [
    ['list_events', 'events', 'event_id', 61],
    ['list_event_names', 'event_names', 'name', 61],
    // 61 events and one message.
    ['get_person', 'timeline', 'url', 62],
  ] as const) {
    const input = name === 'get_person' ? { user_id: 'u_1' } : {}
    const first = await a.mcp.tool(name, input)
    const rows = first.json[list] as Record<string, unknown>[]
    expect(rows, name).toHaveLength(50)
    const next = await a.mcp.tool(name, {
      ...input,
      before: first.json.next_before,
    })
    rows.push(...(next.json[list] as Record<string, unknown>[]))
    expect(next.json.next_before, name).toBeNull()
    expect(new Set(rows.map((row) => row[key])).size, name).toBe(total)
  }
})

it('5.5: a long value is left out of a list, and explain gives it whole', async () => {
  await trackOk(a.setup, {
    event: 'imported',
    user_id: 'u_1',
    event_id: 'imported:1',
    properties: { notes: 'x'.repeat(5000) },
  })
  await drainAll(a.setup)
  const list = await a.mcp.tool('list_events')
  expect(list.text).not.toContain('xxxxx')
  expect(list.text).toContain('explain with this event_id')
  const whole = await a.mcp.tool('explain', { id: 'imported:1' })
  expect(whole.text).toContain('x'.repeat(5000))
})

it('5.6: explain says the sentence and the fix of the screen, for a message and for an event', async () => {
  for (const values of [
    { status: 'sent', reason: null, last_error: null },
    { status: 'skipped', reason: 'no_address', last_error: 'phone' },
    { status: 'skipped', reason: 'missing_variable', last_error: 'user.id' },
    { status: 'failed', reason: 'The template was paused.', last_error: null },
    { status: 'failed', reason: 'retries_exhausted', last_error: 'HTTP 500' },
  ]) {
    await setDelivery(a.messageId, values)
    const response = await call(
      'GET',
      `/api/products/${a.setup.productId}/deliveries/${a.messageId}`,
      { session: a.setup.session },
    )
    // What the drawer draws from.
    const { delivery, steps } = (await response.json()) as {
      delivery: ExplainedDelivery
      steps: unknown
    }
    const { json } = await a.mcp.tool('explain', { id: a.messageId })
    const fix = deliveryFix(delivery)
    expect(json).toMatchObject({
      kind: 'message',
      message_id: a.messageId,
      why: deliverySentence(delivery, (iso) => iso),
      steps,
      fix: fix && { text: fix.text, label: fix.link?.label },
    })
  }

  await createRuleOk(a.setup, {
    name: 'Big orders',
    event_name: 'order_paid',
    channel_id: a.setup.channelId,
    conditions: [{ path: 'properties.total', op: 'gte', value: 100 }],
    message: { text: 'Thanks' },
    enabled: true,
  })
  await trackOk(a.setup, {
    event: 'order_paid',
    user_id: 'u_2',
    event_id: 'order_paid:2',
    properties: { total: 5 },
  })
  await trackOk(a.setup, {
    event: 'unheard',
    user_id: 'u_2',
    event_id: 'unheard:1',
  })
  await drainAll(a.setup)
  const event = await a.mcp.tool('explain', { id: 'order_paid:2' })
  const sentences = (event.json.rules as { sentence: string }[]).map(
    (rule) => rule.sentence,
  )
  expect(sentences).toEqual([
    'Welcome: matched.',
    'Big orders: not sent. properties.total was 5, needs at least 100.',
  ])
  const unheard = await a.mcp.tool('explain', { id: 'unheard:1' })
  expect(unheard.json.what_it_did).toBe('No rule or flow listens to unheard.')
})

it('no tool gives a verify token, a signing secret or a provider secret', async () => {
  const token = await call(
    'GET',
    `/api/products/${a.setup.productId}/channels/${a.graphChannelId}/callback`,
    { session: a.setup.session },
  )
  const { token: verifyToken } = (await token.json()) as { token: string }
  expect(verifyToken.length).toBeGreaterThan(20)
  for (const [name, input] of Object.entries(goodCalls(a))) {
    const { text } = await a.mcp.tool(name, input)
    for (const secret of [
      verifyToken,
      graph.config.access_token,
      graph.config.app_secret,
      'whsec_test',
    ]) {
      expect(text, name).not.toContain(secret)
    }
  }
})

it('get_guide without a step is the next one that is not done, and no guide holds a key', async () => {
  const setup = await newWebhookSetup()
  const { secret } = await createAgentKeyOk(setup)
  const mcp = await connectMcp(secret)
  expect((await mcp.tool('get_guide')).json.step).toBe('connect_app')
  for (const step of [
    'connect_app',
    'connect_channel',
    'write_message',
    'test',
    'turn_on',
  ]) {
    const { json, text } = await mcp.tool('get_guide', { step })
    expect(json).toMatchObject({
      step,
      check: expect.any(String),
      url: expect.stringContaining(`/products/${setup.productId}/`),
    })
    expect(text).not.toMatch(/c[ka]_[\w-]{20}/)
  }
})
