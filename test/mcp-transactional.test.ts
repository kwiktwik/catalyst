import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { clearRuns, flowOf, message } from './flows'
import { connectMcp, createAgentKeyOk, type Mcp } from './mcp'
import { drainAll } from './rules'
import {
  type EmailSetup,
  identifyOk,
  newEmailSetup,
  suppressionRows,
  v1,
} from './unsubscribe'
import { trackOk } from './waits'

/** Transactional messages for agents (docs/MCP.md), with the switch on and off. */

afterEach(() => {
  vi.unstubAllGlobals()
})

let setup: EmailSetup
let secret: string
let mcp: Mcp

beforeEach(async () => {
  await clearRuns()
  const made = await newEmailSetup()
  setup = {
    ...made,
    env: { ...made.env, PREVIEW_FEATURES: 'flows,transactional' },
  }
  secret = (await createAgentKeyOk(setup, 'build')).secret
  mcp = await connectMcp(secret, setup.env)
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await drainAll(setup)
  const stop = await v1(setup, 'unsubscribe', {
    user_id: 'u_1',
    medium: 'email',
  })
  expect(stop.status, await stop.clone().text()).toBe(200)
})

type Json = Record<string, unknown>

const page = async (path: string, method = 'GET') => {
  const response = await call(
    method,
    `/api/products/${setup.productId}${path}`,
    { session: setup.session, env: setup.env },
  )
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as Json
}

const stillSends =
  'Unsubscribed from marketing on email, would still send: this message is transactional.'

const ruleInput = (request_id: string, more: Json = {}) => ({
  request_id,
  name: 'Order paid',
  event_name: 'cart_abandoned',
  channel_id: setup.channelId,
  message: { subject: 'Paid', html: '<p>Paid</p>' },
  ...more,
})

it('an agent marks a rule, sees it would still send, and a person turns it on', async () => {
  const plain = await mcp.tool('create_rule', ruleInput('r1'))
  const marked = await mcp.tool(
    'create_rule',
    ruleInput('r2', { transactional: true }),
  )
  const idOf = ({ json }: { json: Json }) => (json.rule as Json).rule_id
  expect((plain.json.rule as Json).transactional).toBe(false)
  expect((marked.json.rule as Json).transactional).toBe(true)

  const stopped = await mcp.tool('test_rule', { rule_id: idOf(plain) })
  expect(stopped.json.stops).toMatchObject([{ code: 'unsubscribed' }])
  const tested = await mcp.tool('test_rule', { rule_id: idOf(marked) })
  expect(tested.json.still_sends).toBe(stillSends)
  expect(tested.json.stops).toEqual([])

  const asked = await mcp.tool('turn_on_rule', {
    rule_id: idOf(marked),
    revision: (marked.json.rule as Json).revision,
  })
  expect(asked.json.status).toBe('needs_approval')
  const approval = `/approvals/${asked.json.approval_id}`
  expect(JSON.stringify(await page(approval))).toContain('"transactional":true')
  await page(`${approval}/approve`, 'POST')
  const { changes } = await page('/changes')
  expect(changes).toContainEqual(
    expect.objectContaining({
      action: 'turned_on',
      details: expect.objectContaining({ transactional: 1 }),
    }),
  )
})

it('an agent marks a message of a flow, and the publish says how many', async () => {
  const step = (id: string) => ({
    ...message(id, setup.channelId),
    message: { subject: id, html: `<p>${id}</p>` },
  })
  const created = await mcp.tool('create_flow', {
    request_id: 'f1',
    name: 'Order',
    definition: flowOf([{ ...step('m1'), transactional: true }, step('m2')]),
  })
  expect(created.json).toMatchObject({ status: 'done', problems: [] })
  const flow = created.json.flow as Json
  const tested = await mcp.tool('test_flow', { flow_id: flow.flow_id })
  expect(tested.json.path).toMatchObject([
    { step_id: 'm1', would_send: true, still_sends: stillSends },
    { step_id: 'm2', would_send: false },
  ])
  const { flow: read } = await page(`/flows/${flow.flow_id}`)
  await call(
    'POST',
    `/api/products/${setup.productId}/flows/${flow.flow_id}/publish`,
    {
      session: setup.session,
      env: setup.env,
      body: { revision: (read as Json).revision },
    },
  )
  const { changes } = await page('/changes')
  expect(changes).toContainEqual(
    expect.objectContaining({
      target: 'flow',
      details: expect.objectContaining({ transactional: 1 }),
    }),
  )
})

it('an agent unsubscribes from marketing unless it says everything', async () => {
  const reach = async () =>
    (await suppressionRows(setup.productId)).map((row) => row.reach)
  const input = { user_id: 'u_1', medium: 'email' }
  await mcp.tool('unsubscribe_person', input)
  expect(await reach()).toEqual(['marketing'])
  await mcp.tool('unsubscribe_person', { ...input, reach: 'everything' })
  expect(await reach()).toEqual(['everything'])
})

it('with the switch off no tool and no guide names it', async () => {
  const off = await connectMcp(secret, {
    ...setup.env,
    PREVIEW_FEATURES: 'flows',
  })
  const told = async ({ client, tool }: Mcp) =>
    JSON.stringify([
      (await client.listTools()).tools,
      (await tool('get_guide', { step: 'write_message' })).json,
    ])
  expect(await told(off)).not.toMatch(/transactional/i)
  expect(await told(mcp)).toMatch(/transactional/i)
  const refused = await off.tool(
    'create_rule',
    ruleInput('r1', { transactional: true }),
  )
  expect(refused.isError).toBe(true)
})
