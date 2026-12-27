import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { call, login } from './api'
import { channelsPath } from './channels'
import { watchedDb } from './flows'
import { connectMcp, createAgentKeyOk, type Mcp } from './mcp'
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
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  newEmailSetup,
  suppressionRows,
  v1,
} from './unsubscribe'
import { day, trackOk } from './waits'

/** KWIK-2173 7.3, 7.4 and 7.7: what an agent asks for, and a person's yes or no. */

afterEach(() => {
  vi.unstubAllGlobals()
})

type World = {
  setup: Setup
  mcp: Mcp
  agentSecret: string
  rule: RuleJson
}

async function newWorld(): Promise<World> {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    name: 'Cart reminder',
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name | default: "there" }}' },
    enabled: false,
  })
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: 'cart:1',
  })
  await drainAll(setup)
  const { secret } = await createAgentKeyOk(setup, 'build')
  return { setup, mcp: await connectMcp(secret), agentSecret: secret, rule }
}

let w: World

beforeEach(async () => {
  w = await newWorld()
})

type Owner = { session: string; productId: string }

function approvalPath(owner: Owner, id: string, decision = ''): string {
  return `/api/products/${owner.productId}/approvals/${id}${decision}`
}

function decide(owner: Owner, id: string, decision: 'approve' | 'reject') {
  return call('POST', approvalPath(owner, id, `/${decision}`), {
    session: owner.session,
  })
}

async function ask(
  mcp: Mcp,
  name: string,
  input: Record<string, unknown>,
): Promise<string> {
  const { json, text } = await mcp.tool(name, input)
  expect(json.status, `${name}: ${text}`).toBe('needs_approval')
  return String(json.approval_id)
}

async function statusOf(id: string): Promise<unknown> {
  return (await w.mcp.tool('get_approval', { approval_id: id })).json.status
}

function askTurnOn(revision = 1): Promise<string> {
  return ask(w.mcp, 'turn_on_rule', { rule_id: w.rule.id, revision })
}

function ruleRow(ruleId = w.rule.id) {
  return env.DB.prepare(
    'SELECT name, enabled, revision, deleted_at FROM rules WHERE id = ?1',
  )
    .bind(ruleId)
    .first<Record<string, unknown>>()
}

async function changesOf(owner: Owner) {
  const response = await call(
    'GET',
    `/api/products/${owner.productId}/changes`,
    { session: owner.session },
  )
  return ((await response.json()) as { changes: Record<string, unknown>[] })
    .changes
}

async function errorOf(response: Response) {
  const { error } = (await response.json()) as {
    error: { code: string; message: string }
  }
  return { status: response.status, ...error }
}

it('7.3: each action runs once a person approves it, and is logged as theirs, asked by the agent', async () => {
  const { setup, mcp, rule } = w
  const { session, productId, channelId } = setup
  await v1(setup, 'unsubscribe', { user_id: 'u_1', medium: 'email' })
  const { json } = await mcp.tool('check_setup')
  const [key] = json.write_keys as { write_key_id: string }[]
  const rows = async (table: string) => (await productRows(productId))[table]
  const actions: [
    string,
    () => Record<string, unknown>,
    /** The row "Recent changes" gets, `null` for none. */
    Record<string, unknown> | null,
    () => Promise<void>,
  ][] = [
    [
      'turn_on_rule',
      () => ({ rule_id: rule.id, revision: 1 }),
      { action: 'turned_on' },
      async () => {
        expect(await ruleRow()).toMatchObject({ enabled: 1, revision: 2 })
      },
    ],
    [
      'update_rule',
      () => ({ rule_id: rule.id, revision: 2, name: 'Cart', wait_seconds: 60 }),
      { action: 'edited' },
      async () => {
        expect(await ruleRow()).toMatchObject({ name: 'Cart', revision: 3 })
      },
    ],
    [
      'send_test_message',
      () => ({ channel_id: channelId, message: { text: 'Test one' } }),
      null,
      async () => {
        expect(setup.receiver.received).toHaveLength(1)
        expect(setup.receiver.received[0]?.body).toContain('Test one')
        expect(await rows('deliveries')).toEqual([])
      },
    ],
    [
      'resubscribe_person',
      () => ({ user_id: 'u_1', medium: 'email' }),
      { action: 'resubscribed' },
      async () => expect(await rows('suppressions')).toEqual([]),
    ],
    [
      'delete_rule',
      () => ({ rule_id: rule.id, revision: 3 }),
      { action: 'deleted', target: 'rule' },
      async () => {
        expect((await ruleRow())?.deleted_at).toEqual(expect.any(Number))
      },
    ],
    [
      'remove_channel',
      () => ({ channel_id: channelId, revision: 1 }),
      { action: 'deleted', target: 'channel' },
      async () => {
        expect((await rows('channels'))?.[0]?.deleted_at).not.toBeNull()
      },
    ],
    [
      'revoke_write_key',
      () => ({ write_key_id: key?.write_key_id }),
      { action: 'revoked', target: 'write_key' },
      async () => {
        expect((await rows('write_keys'))?.[0]?.revoked_at).not.toBeNull()
      },
    ],
    [
      'delete_person',
      () => ({ user_id: 'u_1' }),
      { action: 'deleted', target: 'user' },
      async () => expect(await rows('profiles')).toEqual([]),
    ],
  ]
  for (const [name, input, change, check] of actions) {
    const id = await ask(mcp, name, input())
    const page = await call('GET', approvalPath(setup, id), { session })
    expect(page.status, name).toBe(200)
    expect(await page.json(), name).toMatchObject({
      approval: { status: 'pending', agent: 'Claude' },
    })
    const count = (await changesOf(setup)).length
    const response = await decide(setup, id, 'approve')
    expect(response.status, `${name}: ${await response.clone().text()}`).toBe(
      200,
    )
    await check()
    const { json: read, text } = await mcp.tool('get_approval', {
      approval_id: id,
    })
    expect(read, name).toMatchObject({ status: 'done' })
    // Who approved it stays on the screens.
    expect(text, name).not.toContain('@example.com')
    const changes = await changesOf(setup)
    expect(changes.length - count, name).toBe(change ? 1 : 0)
    if (change) {
      expect(changes[0], name).toMatchObject({
        by: { type: 'person' },
        details: { asked_by: 'Claude' },
        ...change,
      })
    }
  }
})

it('7.3: several clicks at once send one test message', async () => {
  const { setup, mcp } = w
  const id = await ask(mcp, 'send_test_message', {
    channel_id: setup.channelId,
    message: { text: 'Once' },
  })
  const answers = await Promise.all(
    [1, 2, 3, 4].map(() => decide(setup, id, 'approve')),
  )
  expect(answers.map((answer) => answer.status).sort()).toEqual([
    200, 409, 409, 409,
  ])
  for (const answer of answers.filter(({ status }) => status === 409)) {
    expect(await errorOf(answer)).toMatchObject({ code: 'approval_used' })
  }
  expect(setup.receiver.received).toHaveLength(1)
})

it('KWIK-2165: the same request several times at once is one approval', async () => {
  const { setup, mcp } = w
  const test = { channel_id: setup.channelId, message: { text: 'Once' } }
  const ids = await Promise.all(
    [1, 2, 3, 4].map(() => ask(mcp, 'send_test_message', test)),
  )
  expect(new Set(ids).size).toBe(1)
  const rows = await productRows(setup.productId)
  expect(rows.approvals).toHaveLength(1)
})

it('KWIK-2165: a channel edited while its test message is approved sends nothing', async () => {
  const { setup, mcp } = w
  const id = await ask(mcp, 'send_test_message', {
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  let edited = false
  // The edit lands after the request was found unchanged and before the send.
  const racing = watchedDb(setup.env, async (run, sql) => {
    const result = await run()
    if (!edited && /^update "approvals"/i.test(sql)) {
      edited = true
      await call('PATCH', channelsPath(setup.productId, setup.channelId), {
        session: setup.session,
        body: { name: 'Renamed' },
      })
    }
    return result
  })
  const response = await call('POST', approvalPath(setup, id, '/approve'), {
    session: setup.session,
    env: racing,
  })
  expect(edited).toBe(true)
  expect(await errorOf(response)).toMatchObject({
    status: 409,
    code: 'changed',
  })
  expect(setup.receiver.received).toEqual([])
  expect(await statusOf(id)).toBe('failed')
})

it('7.3: a yes and a no at once: one of them counts', async () => {
  const id = await askTurnOn()
  const [yes, no] = await Promise.all([
    decide(w.setup, id, 'approve'),
    decide(w.setup, id, 'reject'),
  ])
  expect([yes?.status, no?.status].sort()).toEqual([200, 409])
  expect((await ruleRow())?.enabled).toBe(yes?.status === 200 ? 1 : 0)
})

it('7.3: expired, rejected, used and changed requests are each refused with a sentence', async () => {
  const { setup, mcp, rule } = w
  const refused = async (id: string, code: string, status: string) => {
    for (const decision of ['approve', 'reject'] as const) {
      const error = await errorOf(await decide(setup, id, decision))
      expect(error).toMatchObject({ status: 409, code })
      expect(error.message).toMatch(/^[A-Z].*\.$/)
    }
    expect(await statusOf(id)).toBe(status)
  }

  const expired = await askTurnOn()
  const { results } = await env.DB.prepare(
    'SELECT created_at, expires_at FROM approvals WHERE id = ?1',
  )
    .bind(expired)
    .all<{ created_at: number; expires_at: number }>()
  expect((results[0]?.expires_at ?? 0) - (results[0]?.created_at ?? 0)).toBe(
    day,
  )
  await env.DB.prepare('UPDATE approvals SET expires_at = ?2 WHERE id = ?1')
    .bind(expired, Date.now() - 1)
    .run()
  await refused(expired, 'approval_expired', 'expired')

  const rejected = await askTurnOn()
  expect(rejected).not.toBe(expired)
  expect((await decide(setup, rejected, 'reject')).status).toBe(200)
  await refused(rejected, 'approval_rejected', 'rejected')
  expect(await ruleRow()).toMatchObject({ enabled: 0, revision: 1 })

  const edited = await askTurnOn()
  // The same request again, while it waits, is the same approval.
  expect(await askTurnOn()).toBe(edited)
  await patchRule(setup, rule.id, { message: { text: 'Other words' } })
  await refused(edited, 'changed', 'changed')
  expect((await ruleRow())?.enabled).toBe(0)

  const used = await askTurnOn(2)
  expect((await decide(setup, used, 'approve')).status).toBe(200)
  await patchRule(setup, rule.id, { enabled: false })
  await refused(used, 'approval_used', 'done')
  expect((await ruleRow())?.enabled).toBe(0)

  const gone = await askTurnOn(4)
  await deleteRule(setup, rule.id)
  await refused(gone, 'changed', 'changed')

  // The channel of a test message may point somewhere else by now.
  const test = await ask(mcp, 'send_test_message', {
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  await call('PATCH', channelsPath(setup.productId, setup.channelId), {
    session: setup.session,
    body: { name: 'Renamed' },
  })
  await refused(test, 'changed', 'changed')
  expect(setup.receiver.received).toEqual([])
})

it('7.3: an action that does not work is told to the person and to the agent, and is not run again', async () => {
  const { setup, mcp } = w
  const id = await ask(mcp, 'send_test_message', {
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  setup.receiver.reply(500)
  const failed = await errorOf(await decide(setup, id, 'approve'))
  expect(failed).toMatchObject({ status: 422, code: 'not_sent' })
  expect(await statusOf(id)).toBe('failed')
  expect(await errorOf(await decide(setup, id, 'approve'))).toMatchObject({
    code: 'approval_used',
  })
  expect(setup.receiver.received).toHaveLength(1)
})

it('7.4: no tool approves, and the routes refuse an agent key, no session and another account', async () => {
  const { setup, mcp, agentSecret } = w
  const id = await askTurnOn()
  const { tools } = await mcp.client.listTools()
  expect(
    tools.filter(({ name }) => /approve|reject|decide/.test(name)),
  ).toEqual([])
  const bearer = { authorization: `Bearer ${agentSecret}` }
  const other = await login()
  for (const decision of ['/approve', '/reject']) {
    const path = approvalPath(setup, id, decision)
    const answers = [
      await call('POST', path, { headers: bearer }),
      await call('POST', path, { headers: bearer, session: setup.session }),
      await call('POST', path),
      await call('POST', path, { session: other.session }),
      // Another site's page in the person's browser.
      await call('POST', path, {
        session: setup.session,
        headers: { origin: 'https://evil.example' },
      }),
    ]
    expect(answers.map(({ status }) => status)).toEqual([
      401, 403, 401, 404, 403,
    ])
  }
  expect(await statusOf(id)).toBe('pending')
  expect((await ruleRow())?.enabled).toBe(0)
})

it('7.3: the page of a rule shows whom it reaches, its message and what an edit changes', async () => {
  const { setup, mcp, rule } = w
  const read = async (id: string) => {
    const response = await call('GET', approvalPath(setup, id), {
      session: setup.session,
    })
    return (await response.json()) as Record<string, unknown>
  }
  const id = await askTurnOn()
  expect(await read(id)).toMatchObject({
    approval: { ask: 'turn on "Cart reminder"', agent: 'Claude' },
    rule: {
      reach: { arrived: 1, people: 1 },
      preview: { fields: [{ value: 'Hi Asha' }] },
      problem: null,
    },
  })
  await decide(setup, id, 'approve')
  // Nothing to decide any more, so no details either.
  expect(await read(id)).toMatchObject({ rule: null })

  const edit = await ask(mcp, 'update_rule', {
    rule_id: rule.id,
    revision: 2,
    message: { text: 'Bye' },
  })
  expect(await read(edit)).toMatchObject({
    rule: {
      rule: { message: { text: expect.stringContaining('Hi') } },
      after: { message: { text: 'Bye' }, enabled: true },
      preview: { fields: [{ value: 'Bye' }] },
    },
  })
  const list = await call('GET', `/api/products/${setup.productId}/approvals`, {
    session: setup.session,
  })
  expect(await list.json()).toMatchObject({ approvals: [{ id: edit }] })
})

it('what a provider says about a failed test message is masked for the agent', async () => {
  const { setup, mcp, test } = await newEmailWorld()
  const id = await ask(mcp, 'send_test_message', test)
  setup.provider.on('/emails', {
    status: 422,
    body: { message: 'Not verified: ops@acme.example' },
  })
  expect((await decide(setup, id, 'approve')).status).toBe(422)
  const { json, text } = await mcp.tool('get_approval', { approval_id: id })
  expect(json).toMatchObject({ status: 'failed', result: null })
  expect(text).not.toContain('ops@acme')
})

async function newEmailWorld() {
  const setup: EmailSetup = await newEmailSetup()
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  const { secret } = await createAgentKeyOk(setup, 'build')
  const mcp = await connectMcp(secret)
  const test = {
    channel_id: setup.channelId,
    to: 'asha@example.com',
    message: { subject: 'Hi', html: '<p>Hi</p>' },
  }
  return { setup, mcp, test }
}

it('G3: a test message is not sent to a person who unsubscribed, before or after the request', async () => {
  const { setup, mcp, test } = await newEmailWorld()
  const waiting = await ask(mcp, 'send_test_message', test)
  await v1(setup, 'unsubscribe', { user_id: 'u_1', medium: 'email' })
  const refused = await mcp.tool('send_test_message', test)
  expect(refused.isError).toBe(true)
  const response = await decide(setup, waiting, 'approve')
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(emailsSent(setup.provider)).toEqual([])
})

it('7.3: a person who unsubscribes again after the request stays unsubscribed', async () => {
  const { setup, mcp } = await newEmailWorld()
  const person = { user_id: 'u_1', medium: 'email' }
  await v1(setup, 'unsubscribe', person)
  await env.DB.prepare(
    'UPDATE suppressions SET created_at = created_at - 1000 WHERE product_id = ?1',
  )
    .bind(setup.productId)
    .run()
  const id = await ask(mcp, 'resubscribe_person', person)
  await v1(setup, 'resubscribe', person)
  await new Promise((resolve) => setTimeout(resolve, 5))
  await v1(setup, 'unsubscribe', person)
  expect(await errorOf(await decide(setup, id, 'approve'))).toMatchObject({
    code: 'changed',
  })
  expect(await suppressionRows(setup.productId)).toHaveLength(1)
})

it('7.3: a person whose address is unsubscribed after the request stays unsubscribed', async () => {
  const { setup, mcp } = await newEmailWorld()
  const person = { user_id: 'u_1', medium: 'email' }
  await v1(setup, 'unsubscribe', person)
  const id = await ask(mcp, 'resubscribe_person', person)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const addresses = { addresses: ['Asha@example.com'], medium: 'email' }
  await v1(setup, 'unsubscribe', addresses)
  expect(await errorOf(await decide(setup, id, 'approve'))).toMatchObject({
    code: 'changed',
  })
  expect(await suppressionRows(setup.productId)).toHaveLength(1)
})

it('7.7: deleting a person keeps each approval and its status, without the person or the action', async () => {
  const { setup, mcp, test } = await newEmailWorld()
  await identifyOk(setup, 'u_2', { email: 'bo@example.com' })
  await v1(setup, 'unsubscribe', { user_id: 'u_2', medium: 'email' })
  const sending = await ask(mcp, 'send_test_message', test)
  const other = await ask(mcp, 'resubscribe_person', {
    user_id: 'u_2',
    medium: 'email',
  })
  const deleting = await ask(mcp, 'delete_person', { user_id: 'u_1' })
  expect((await decide(setup, deleting, 'approve')).status).toBe(200)

  const { results } = await env.DB.prepare(
    'SELECT id, status, user_id, input, result FROM approvals WHERE product_id = ?1',
  )
    .bind(setup.productId)
    .all<{ id: string; status: string; user_id: string; input: string }>()
  const row = (id: string) => results.find((one) => one.id === id)
  expect(row(sending)).toMatchObject({
    status: 'pending',
    user_id: null,
    input: null,
  })
  expect(row(deleting)).toMatchObject({
    status: 'done',
    user_id: null,
    input: null,
  })
  expect(row(other)).toMatchObject({ user_id: 'u_2' })
  expect(row(other)?.input).toContain('email')
  expect(JSON.stringify([row(sending), row(deleting)])).not.toMatch(/u_1|asha@/)
  // Without its action it cannot run.
  expect(await errorOf(await decide(setup, sending, 'approve'))).toMatchObject({
    code: 'changed',
  })
  expect(emailsSent(setup.provider)).toEqual([])
})

it('7.7: the nightly prune removes old approvals and keeps newer ones', async () => {
  const old = await askTurnOn()
  await decide(w.setup, old, 'reject')
  const now = Date.now()
  const days = Number(env.DELIVERY_RETENTION_DAYS)
  await env.DB.prepare(
    'UPDATE approvals SET created_at = ?2, expires_at = ?3 WHERE id = ?1',
  )
    .bind(old, now - (days + 2) * day, now - (days + 1) * day)
    .run()
  const kept = await askTurnOn()
  await prune(env, now)
  const { approvals } = await productRows(w.setup.productId)
  expect(approvals?.map((row) => row.id)).toEqual([kept])
})
