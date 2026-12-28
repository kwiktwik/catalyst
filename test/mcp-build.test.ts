import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { secret as channelSecret } from './channels'
import {
  createFlowOk,
  type FlowJson,
  message as flowMessage,
  flowOf,
  liveFlow,
  wait,
} from './flows'
import { connectMcp, createAgentKeyOk, type Mcp } from './mcp'
import { receiverUrl } from './receiver'
import { productRows } from './retention'
import {
  createRuleOk,
  deleteRule,
  drainAll,
  newWebhookSetup,
  patchRule,
  type RuleJson,
  type Setup,
} from './rules'
import { identifyOk } from './unsubscribe'
import { trackOk } from './waits'

/** KWIK-2173: every tool that changes something, with a Read key, a Build key and another product's ids. */

afterEach(() => {
  vi.unstubAllGlobals()
})

type World = {
  setup: Setup
  read: Mcp
  build: Mcp
  /** Secrets of the two keys. */
  secrets: string[]
  off: RuleJson
  on: RuleJson
  draftFlow: FlowJson
  liveFlow: FlowJson
  writeKeyId: string
}

const message = { text: 'Hi {{ user.traits.first_name | default: "there" }}' }

async function newWorld(): Promise<World> {
  const setup = await newWebhookSetup()
  const rule = { channel_id: setup.channelId, message }
  const off = await createRuleOk(setup, {
    ...rule,
    name: 'Cart reminder',
    event_name: 'cart_abandoned',
    enabled: false,
  })
  const on = await createRuleOk(setup, {
    ...rule,
    event_name: 'signed_up',
    enabled: true,
  })
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  await identifyOk(setup, 'u_2', { first_name: 'Asha' })
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: 'cart:1',
  })
  await drainAll(setup)
  const steps = [wait('s1'), flowMessage('s2', setup.channelId)]
  const draftFlow = await createFlowOk(setup, flowOf(steps))
  const live = await liveFlow(setup, flowOf(steps))
  const read = await createAgentKeyOk(setup)
  const build = await createAgentKeyOk(setup, 'build')
  const mcp = await connectMcp(build.secret)
  const { json } = await mcp.tool('check_setup')
  const [key] = json.write_keys as { write_key_id: string }[]
  return {
    setup,
    read: await connectMcp(read.secret),
    build: mcp,
    secrets: [read.secret, build.secret],
    off,
    on,
    draftFlow,
    liveFlow: live,
    writeKeyId: key?.write_key_id ?? '',
  }
}

let a: World

beforeEach(async () => {
  a = await newWorld()
})

type Call = [
  name: string,
  input: Record<string, unknown>,
  /** What a Build key gets. */
  status: 'done' | 'needs_person' | 'needs_approval',
]

/** A good call of every tool that needs Build access. Those that delete come last. */
function goodCalls(world: World): Call[] {
  const { setup, off, on, writeKeyId } = world
  const draft = { flow_id: world.draftFlow.id }
  const live = { flow_id: world.liveFlow.id }
  const channel = { channel_id: setup.channelId }
  const person = { user_id: 'u_1' }
  return [
    ['request_write_key', { name: 'Production' }, 'needs_person'],
    ['revoke_write_key', { write_key_id: writeKeyId }, 'needs_approval'],
    ['rename_channel', { ...channel, name: 'Hook', revision: 1 }, 'done'],
    ['request_channel_connection', { kind: 'webhook' }, 'needs_person'],
    ['request_channel_change', { ...channel, name: 'New' }, 'needs_person'],
    ['send_test_message', { ...channel, message }, 'needs_approval'],
    ['remove_channel', { ...channel, revision: 2 }, 'needs_approval'],
    [
      'create_rule',
      {
        request_id: 'welcome-1',
        name: 'Thanks',
        event_name: 'order_paid',
        ...channel,
        message,
      },
      'done',
    ],
    ['update_rule', { rule_id: off.id, revision: 1, name: 'Cart' }, 'done'],
    [
      'update_rule',
      { rule_id: on.id, revision: 1, wait_seconds: 60 },
      'needs_approval',
    ],
    ['test_rule', { rule_id: off.id }, 'done'],
    ['turn_on_rule', { rule_id: off.id, revision: 2 }, 'needs_approval'],
    ['delete_rule', { rule_id: off.id, revision: 2 }, 'needs_approval'],
    ['pause_rule', { rule_id: on.id }, 'done'],
    ['resume_rule', { rule_id: on.id, revision: 1 }, 'needs_approval'],
    ['turn_off_rule', { rule_id: on.id }, 'done'],
    [
      'create_flow',
      {
        request_id: 'cart-1',
        name: 'Cart',
        definition: flowOf([flowMessage('s1', setup.channelId)]),
      },
      'done',
    ],
    ['update_flow', { ...draft, revision: 1, name: 'Cart' }, 'done'],
    ['test_flow', draft, 'done'],
    ['convert_rule', { rule_id: off.id }, 'done'],
    ['publish_flow', { ...draft, revision: 2 }, 'needs_approval'],
    ['delete_flow', { ...draft, revision: 2 }, 'needs_approval'],
    ['pause_flow', live, 'done'],
    ['resume_flow', { ...live, revision: 2 }, 'needs_approval'],
    ['turn_off_flow', { ...live, people: 'stop' }, 'done'],
    ['remove_person_from_flow', { ...live, ...person }, 'done'],
    ['unsubscribe_person', { ...person, medium: 'email' }, 'done'],
    ['resubscribe_person', { ...person, medium: 'email' }, 'needs_approval'],
    ['delete_person', person, 'needs_approval'],
    ['merge_people', { ...person, into_user_id: 'u_2' }, 'needs_approval'],
  ]
}

function ruleRow(ruleId: string) {
  return env.DB.prepare('SELECT * FROM rules WHERE id = ?1')
    .bind(ruleId)
    .first<Record<string, unknown>>()
}

/** Everything of the product but the time its agent keys were last used. */
async function stored(productId: string) {
  const { agent_keys: _, ...rows } = await productRows(productId)
  return rows
}

it('7.1, 7.2: a Read key is refused with the reason, and a Build key gets each tool', async () => {
  const calls = goodCalls(a)
  const { tools } = await a.read.client.listTools()
  const building = tools.filter((tool) => !tool.annotations?.readOnlyHint)
  expect(new Set(calls.map(([name]) => name))).toEqual(
    new Set(building.map((tool) => tool.name)),
  )
  for (const tool of building) {
    expect(tool.description, tool.name).toContain('Build access')
    expect(tool.annotations?.destructiveHint, tool.name).toBe(
      calls.some(([name, , s]) => name === tool.name && s === 'needs_approval'),
    )
    expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain(
      'product_id',
    )
  }

  const before = await stored(a.setup.productId)
  for (const [name, input] of calls) {
    const { isError, json } = await a.read.tool(name, input)
    expect(isError, name).toBe(true)
    expect(json, name).toMatchObject({
      error: {
        code: 'needs_build_access',
        message: `This agent ${env.AGENTS_SIGN_IN ? '' : 'key '}can only read, and ${name} changes something.`,
      },
      next_step: expect.stringContaining(
        env.AGENTS_SIGN_IN
          ? 'choose Build'
          : `/products/${a.setup.productId}/agents`,
      ),
    })
  }
  expect(await stored(a.setup.productId)).toEqual(before)

  for (const [name, input, status] of calls) {
    const { json, text } = await a.build.tool(name, input)
    expect(json.status, `${name}: ${text}`).toBe(status)
    if (status !== 'needs_approval') continue
    expect(json, name).toMatchObject({
      approval_id: expect.stringMatching(/^apr_/),
      approval_url: expect.stringContaining(
        `/products/${a.setup.productId}/approvals/${json.approval_id}`,
      ),
    })
    const asked = await a.read.tool('get_approval', {
      approval_id: json.approval_id,
    })
    expect(asked.json.status, name).toBe('pending')
  }
  // What needs a yes did not happen: nothing went out, and nothing is gone.
  expect(a.setup.receiver.received).toEqual([])
  expect(await ruleRow(a.off.id)).toMatchObject({
    enabled: 0,
    deleted_at: null,
    name: 'Cart',
  })
  expect(await ruleRow(a.on.id)).toMatchObject({ enabled: 0, wait_seconds: 0 })
  const rows = await productRows(a.setup.productId)
  expect(rows.profiles).toHaveLength(2)
  expect(rows.write_keys?.map((row) => row.revoked_at)).toEqual([null])
  expect(rows.channels?.map((row) => row.deleted_at)).toEqual([null])
  expect(rows.suppressions).toHaveLength(1)
})

it('7.1: another product’s ids are not found by any of them', async () => {
  const b = await newWorld()
  await identifyOk(b.setup, 'u_b', { first_name: 'Bo' })
  const before = await stored(b.setup.productId)
  for (const [name, input] of goodCalls(b)) {
    const own = { ...input, ...(input.user_id ? { user_id: 'u_b' } : {}) }
    if (['request_write_key', 'request_channel_connection'].includes(name)) {
      continue
    }
    const { json, text } = await a.build.tool(name, own)
    if (name === 'create_flow') {
      // A draft may have gaps, so it is saved, and says that there is no such channel here.
      expect(json, text).toMatchObject({
        problems: [{ step_id: 's1', field: 'channel_id' }],
      })
      continue
    }
    const code =
      name === 'create_rule'
        ? expect.stringMatching(/not_found|invalid_channel_id/)
        : 'not_found'
    expect(json, `${name}: ${text}`).toMatchObject({ error: { code } })
  }
  expect(await stored(b.setup.productId)).toEqual(before)
})

it('no result of any tool holds a write key, an agent key or a channel’s secret', async () => {
  const texts: string[] = []
  const { tools } = await a.read.client.listTools()
  const called = new Set<string>()
  const say = async (name: string, input: Record<string, unknown>) => {
    called.add(name)
    const { text, json } = await a.build.tool(name, input)
    texts.push(text)
    return json
  }
  const channel_id = a.setup.channelId
  for (const [name, input] of goodCalls(a)) {
    const { approval_id } = await say(name, input)
    if (approval_id) await say('get_approval', { approval_id })
  }
  for (const [name, input] of Object.entries({
    check_setup: {},
    get_guide: { step: 'flows' },
    list_channel_kinds: {},
    list_channels: {},
    list_templates: { channel_id },
    get_channel_setup: { channel_id },
    list_rules: {},
    get_rule: { rule_id: a.on.id },
    preview_message: { event_name: 'cart_abandoned', channel_id, message },
    list_flows: {},
    get_flow: { flow_id: a.liveFlow.id },
    list_flow_people: { flow_id: a.liveFlow.id },
    list_events: {},
    list_event_names: {},
    list_messages: {},
    explain: { id: 'cart:1' },
    get_person: { user_id: 'u_1' },
  })) {
    await say(name, input)
  }
  expect([...called].sort()).toEqual(tools.map((tool) => tool.name).sort())
  for (const text of texts) {
    expect(text).not.toMatch(/c[ka]_[\w-]{20}/)
    for (const secret of [a.setup.key, channelSecret, ...a.secrets]) {
      expect(text).not.toContain(secret)
    }
  }
})

it('7.6: the same request_id gives the first rule, one after the other and at once', async () => {
  const input = {
    request_id: 'retry-1',
    name: 'Thanks',
    event_name: 'order_paid',
    channel_id: a.setup.channelId,
    message,
  }
  const answers = await Promise.all(
    [1, 2, 3].map(() => a.build.tool('create_rule', input)),
  )
  answers.push(
    await a.build.tool('create_rule', { ...input, name: 'Something else' }),
  )
  const rules = answers.map(
    ({ json }) =>
      json.rule as { rule_id: string; name: string; enabled: boolean },
  )
  expect(new Set(rules.map((rule) => rule.rule_id)).size).toBe(1)
  expect(rules.at(-1)).toMatchObject({ name: 'Thanks', enabled: false })
  const rows = await productRows(a.setup.productId)
  expect(rows.rules).toHaveLength(3)
  expect(
    rows.changes?.filter((row) => row.target_id === rules[0]?.rule_id),
  ).toHaveLength(1)

  // Another product may use the same one.
  const b = await newWorld()
  const other = await b.build.tool('create_rule', {
    ...input,
    channel_id: b.setup.channelId,
  })
  expect(other.json.status).toBe('done')

  // A deleted rule does not come back.
  await deleteRule(a.setup, rules[0]?.rule_id ?? '')
  const again = await a.build.tool('create_rule', input)
  expect(again.json).toMatchObject({ error: { code: 'request_used' } })
  const without = await a.build.tool('create_rule', {
    ...input,
    request_id: undefined,
  })
  expect(without.json).toMatchObject({ error: { code: 'invalid_request_id' } })
  // It is made off, whatever is sent.
  const on = await a.build.tool('create_rule', { ...input, enabled: true })
  expect(on.isError).toBe(true)
})

it('7.6: an update from an older revision is refused, and says how to go on', async () => {
  expect((await patchRule(a.setup, a.off.id, { name: 'By hand' })).status).toBe(
    200,
  )
  for (const [name, input] of [
    ['update_rule', { rule_id: a.off.id, name: 'Agent' }],
    ['turn_on_rule', { rule_id: a.off.id }],
    ['delete_rule', { rule_id: a.off.id }],
  ] as const) {
    const stale = await a.build.tool(name, { ...input, revision: 1 })
    expect(stale.json, name).toMatchObject({
      error: { code: 'changed' },
      next_step: expect.stringContaining('revision'),
    })
    const missing = await a.build.tool(name, input)
    expect(missing.json, name).toMatchObject({
      error: { code: 'invalid_revision' },
    })
  }
  expect(await ruleRow(a.off.id)).toMatchObject({ name: 'By hand' })
  // Stopping a rule needs none: it must work at once.
  const off = await a.build.tool('turn_off_rule', { rule_id: a.on.id })
  expect(off.json).toMatchObject({ rule: { enabled: false } })
})

it('7.1: test_rule says what the Test screen says, sends nothing and stores only when it was tested', async () => {
  const { tested_at: _, ...before } = (await ruleRow(a.off.id)) ?? {}
  const { json } = await a.build.tool('test_rule', { rule_id: a.off.id })
  const response = await call(
    'POST',
    `/api/products/${a.setup.productId}/rules/${a.off.id}/test`,
    { session: a.setup.session, body: { event_id: 'cart:1' } },
  )
  const screen = (await response.json()) as {
    fields: unknown
    stops: { sentence: string }[]
  }
  expect((json.stops as { sentence: string }[]).map((s) => s.sentence)).toEqual(
    screen.stops.map((stop) => stop.sentence),
  )
  expect(json).toMatchObject({
    event: { event_id: 'cart:1' },
    customer_data: { fields: screen.fields, traits: { first_name: 'Asha' } },
  })
  const { tested_at, ...after } = (await ruleRow(a.off.id)) ?? {}
  expect(tested_at).toEqual(expect.any(Number))
  expect(after).toEqual(before)
  expect(a.setup.receiver.received).toEqual([])
  expect((await productRows(a.setup.productId)).deliveries).toEqual([])

  const none = await a.build.tool('test_rule', { rule_id: a.on.id })
  expect(none.json).toMatchObject({ error: { code: 'invalid_event_id' } })
})

it('7.1: a channel link holds what the agent knows, never a secret, and changes nothing', async () => {
  const before = await stored(a.setup.productId)
  const url = 'https://hooks.example.com/new?a=1&b=2'
  const connect = await a.build.tool('request_channel_connection', {
    kind: 'webhook',
    name: 'Orders & more',
    config: { url },
  })
  const link = new URL(String(connect.json.url))
  expect(link.pathname).toBe(
    `/products/${a.setup.productId}/channels/new/webhook`,
  )
  expect(Object.fromEntries(link.searchParams)).toEqual({
    name: 'Orders & more',
    'config.url': url,
  })
  const change = await a.build.tool('request_channel_change', {
    channel_id: a.setup.channelId,
    config: { url },
  })
  expect(new URL(String(change.json.url)).pathname).toBe(
    `/products/${a.setup.productId}/channels/${a.setup.channelId}/edit`,
  )
  for (const [config, code] of [
    [{ url: receiverUrl, secret: channelSecret }, 'invalid_config.secret'],
    [{ nope: 'x' }, 'invalid_config.nope'],
    [{ url: 5 }, 'invalid_config.url'],
  ] as const) {
    const refused = await a.build.tool('request_channel_connection', {
      kind: 'webhook',
      config,
    })
    expect(refused.json).toMatchObject({ error: { code } })
    expect(refused.text).not.toContain(channelSecret)
  }
  expect(await stored(a.setup.productId)).toEqual(before)
})

it('7.1: an agent’s writes are logged as the agent, and an unsubscribe holds', async () => {
  await a.build.tool('unsubscribe_person', { user_id: 'u_1', medium: 'email' })
  const response = await call(
    'GET',
    `/api/products/${a.setup.productId}/changes`,
    { session: a.setup.session },
  )
  const { changes } = (await response.json()) as { changes: unknown[] }
  expect(changes[0]).toMatchObject({
    by: { type: 'agent', name: expect.stringMatching(/^Claude/) },
    action: 'unsubscribed',
    user_id: 'u_1',
  })
  const ghost = await a.build.tool('unsubscribe_person', {
    user_id: 'u_ghost',
    medium: 'email',
  })
  expect(ghost.json).toMatchObject({ error: { code: 'not_found' } })
  const fax = await a.build.tool('unsubscribe_person', {
    user_id: 'u_1',
    medium: 'fax',
  })
  expect(fax.json).toMatchObject({ error: { code: 'invalid_medium' } })
})

it('7.5: a limited write key may only ping, track, identify and unsubscribe; a key made without a choice is as before', async () => {
  const { session, productId } = a.setup
  const create = async (body: object) => {
    const response = await call('POST', `/api/products/${productId}/keys`, {
      session,
      body,
    })
    expect(response.status).toBe(201)
    return (await response.json()) as {
      key: { scope: string }
      secret: string
    }
  }
  const limited = await create({ name: 'Server', scope: 'ingest' })
  const plain = await create({ name: 'Old' })
  expect([limited.key.scope, plain.key.scope]).toEqual(['ingest', 'full'])
  const user = { user_id: 'u_1' }
  const calls: [string, string, object | undefined, number][] = [
    ['GET', '/v1/ping', undefined, 200],
    ['POST', '/v1/track', { event: 'x', ...user }, 202],
    ['POST', '/v1/identify', { ...user, traits: { a: 1 } }, 200],
    ['POST', '/v1/unsubscribe', { ...user, medium: 'email' }, 200],
    ['POST', '/v1/resubscribe', { ...user, medium: 'email' }, 403],
    ['DELETE', '/v1/users/u_1', undefined, 403],
  ]
  const answers = async (secret: string) => {
    const statuses: number[] = []
    for (const [method, path, body] of calls) {
      const response = await call(method, path, {
        body,
        env: a.setup.env,
        headers: { authorization: `Bearer ${secret}` },
      })
      statuses.push(response.status)
      if (response.status === 403) {
        expect(await response.json()).toMatchObject({
          error: { code: 'key_scope', message: expect.any(String) },
        })
      }
    }
    return statuses
  }
  expect(await answers(limited.secret)).toEqual(calls.map(([, , , s]) => s))
  // The refused calls changed nothing.
  const rows = await productRows(productId)
  expect(rows.suppressions).toHaveLength(1)
  expect(rows.profiles).toHaveLength(2)
  expect(await answers(plain.secret)).toEqual([200, 202, 200, 200, 200, 200])
})

it('7.5: request_write_key gives a link and makes no key', async () => {
  const { json } = await a.build.tool('request_write_key', {
    name: 'Production server',
  })
  const url = new URL(String(json.url))
  expect(url.pathname).toBe(`/products/${a.setup.productId}/settings/keys/new`)
  expect(Object.fromEntries(url.searchParams)).toEqual({
    name: 'Production server',
  })
  expect((await productRows(a.setup.productId)).write_keys).toHaveLength(1)
})
