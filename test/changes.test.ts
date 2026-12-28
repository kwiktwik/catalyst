import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { updateRule } from '../src/worker/services/rule-writes'
import { call, createKeyOk, createProduct, login } from './api'
import { channelsPath, connectWebhook, listChannels, secret } from './channels'
import { agentKeysPath, createAgentKeyOk } from './mcp'
import { receiverUrl } from './receiver'
import { insertRow } from './retention'
import {
  createRuleOk,
  drainAll,
  newWebhookSetup,
  patchRule,
  rulesPath,
  type Setup,
} from './rules'
import { identifyOk, v1 } from './unsubscribe'
import { day, trackOk } from './waits'

/** KWIK-2172: an edit made from an older revision is refused, and every write leaves one row that says who, what and when. */

afterEach(() => {
  vi.unstubAllGlobals()
})

type Change = {
  id: string
  by: { type: string; name: string }
  action: string
  target: string
  target_id: string | null
  user_id: string | null
  details: {
    name?: string
    fields?: string[]
    medium?: string
    added?: string[]
    event_days?: number
    message_days?: number
  }
  at: string
}

type Owner = Pick<Setup, 'session' | 'productId'>

async function changesOf(owner: Owner, query = '') {
  const response = await call(
    'GET',
    `/api/products/${owner.productId}/changes${query}`,
    { session: owner.session },
  )
  expect(response.status).toBe(200)
  return (await response.json()) as {
    changes: Change[]
    next_before: string | null
  }
}

async function emailOf(session: string): Promise<string> {
  const me = await call('GET', '/api/auth/me', { session })
  return ((await me.json()) as { account: { email: string } }).account.email
}

function changeRows(productId: string) {
  return env.DB.prepare(
    'SELECT * FROM changes WHERE product_id = ?1 ORDER BY rowid',
  )
    .bind(productId)
    .all<{ id: string; user_id: string | null; details: string | null }>()
    .then(({ results }) => results)
}

/** One rule and one channel, each with its address, a first name and how to read its row. */
async function editables(setup: Setup) {
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  return {
    rule: { id: rule.id, path: rulesPath(setup.productId, rule.id) },
    channel: {
      id: setup.channelId,
      path: channelsPath(setup.productId, setup.channelId),
    },
  }
}

function nameInD1(table: 'rules' | 'channels', id: string) {
  return env.DB.prepare(
    `SELECT name, revision, deleted_at FROM ${table} WHERE id = ?1`,
  )
    .bind(id)
    .first()
}

it.each(['rule', 'channel'] as const)(
  '6.2: a %s edited or deleted from an older revision answers 409 with who and when, and nothing is lost',
  async (what) => {
    const setup = await newWebhookSetup()
    const { session } = setup
    const { id, path } = (await editables(setup))[what]
    const table = `${what}s` as const
    const patch = (body: object) => call('PATCH', path, { session, body })

    const first = await patch({ name: 'Theirs', revision: 1 })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      [what]: { name: 'Theirs', revision: 2 },
    })

    const refused = {
      error: {
        code: 'changed',
        message: expect.stringContaining(await emailOf(session)),
        revision: 2,
        changed_by: { type: 'person', name: await emailOf(session) },
        changed_at: (await changesOf(setup)).changes[0]?.at,
      },
    }
    for (const response of [
      await patch({ name: 'Mine', revision: 1 }),
      await call('DELETE', `${path}?revision=1`, { session }),
    ]) {
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual(refused)
    }
    expect(await nameInD1(table, id)).toEqual({
      name: 'Theirs',
      revision: 2,
      deleted_at: null,
    })

    // "Keep mine" sends the revision the refusal gave.
    expect((await patch({ name: 'Mine', revision: 2 })).status).toBe(200)
    // Without a revision it works as it always did.
    expect((await patch({ name: 'Script' })).status).toBe(200)
    expect(await nameInD1(table, id)).toMatchObject({
      name: 'Script',
      revision: 4,
    })
    expect((await patch({ name: 'Mine', revision: 'x' })).status).toBe(400)
    const gone = await call('DELETE', `${path}?revision=4`, { session })
    expect(gone.status).toBe(200)
    expect((await patch({ name: 'Mine', revision: 4 })).status).toBe(404)
  },
)

it('6.2: of several edits at once from one revision, one is saved and logged', async () => {
  const setup = await newWebhookSetup()
  const { rule, channel } = await editables(setup)
  for (const { id, path } of [rule, channel]) {
    const answers = await Promise.all(
      ['A', 'B', 'C'].map((name) =>
        call('PATCH', path, {
          session: setup.session,
          body: { name, revision: 1 },
        }),
      ),
    )
    expect(answers.map((answer) => answer.status).sort()).toEqual([
      200, 409, 409,
    ])
    const { changes } = await changesOf(setup)
    expect(
      changes.filter((c) => c.target_id === id && c.action === 'edited'),
    ).toHaveLength(1)
  }
})

it('6.2: what a send says about a channel, a test and a save that changes nothing are no edits', async () => {
  const setup = await newWebhookSetup()
  const { session, productId, channelId } = setup
  const { rule, channel } = await editables(setup)
  await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'evt_test',
  })
  await drainAll(setup)
  const before = await changeRows(productId)

  setup.receiver.reply(410)
  const sent = await call('POST', `${channel.path}/test`, {
    session,
    body: { message: { text: 'Hi' } },
  })
  expect(sent.status).toBe(200)
  const tested = await call('POST', `${rule.path}/test`, {
    session,
    body: { event_id: 'evt_test' },
  })
  expect(tested.status).toBe(200)
  setup.receiver.reply(200)
  for (const [path, body] of [
    [rule.path, { name: 'Welcome', enabled: true, message: { text: 'Hi' } }],
    [channel.path, { name: 'Orders hook', config: { url: receiverUrl } }],
  ] as const) {
    const response = await call('PATCH', path, { session, body })
    expect(response.status).toBe(200)
  }

  expect(await nameInD1('rules', rule.id)).toMatchObject({ revision: 1 })
  expect(await nameInD1('channels', channelId)).toMatchObject({ revision: 1 })
  expect(await changeRows(productId)).toEqual(before)
})

it('6.3: every write leaves exactly one row with who, what and when, and none holds a secret', async () => {
  const setup = await newWebhookSetup()
  const { session, productId } = setup
  const base = `/api/products/${productId}`
  const by = { type: 'person', name: await emailOf(session) }
  const { rule, channel } = await editables(setup)
  const key = await createKeyOk(session, productId, 'Server')
  const agent = await createAgentKeyOk(setup)
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  // The product, the write key of the set-up, its channel, and the four above.
  const made = await changesOf(setup)
  expect(
    made.changes.map(({ action, target }) => `${action} ${target}`).sort(),
  ).toEqual([
    'created agent_key',
    'created channel',
    'created product',
    'created rule',
    'created write_key',
    'created write_key',
  ])

  const newSecret = 'whsec_other_0123456789abcdef'
  const hidden = 'Only 4 left'
  let count = made.changes.length
  /** One write, and the one row it adds; no `row` when it changes nothing. */
  const write = async (
    [method, path, body]: [string, string, object?],
    status: number,
    row?: Partial<Change>,
  ) => {
    const from = Date.now()
    const response = await call(method, path, { session, body })
    expect([path, response.status]).toEqual([path, status])
    const rows = await changeRows(productId)
    count += row ? 1 : 0
    expect([path, rows.length]).toEqual([path, count])
    if (!row) return
    const added = (await changesOf(setup)).changes.find(
      (change) => change.id === rows.at(-1)?.id,
    )
    expect(added).toMatchObject({ by, ...row })
    const at = Date.parse(added?.at ?? '')
    expect(at).toBeGreaterThanOrEqual(from)
    expect(at).toBeLessThanOrEqual(Date.now())
  }
  const name = 'Welcome'
  const onRule = { target: 'rule', target_id: rule.id }
  const onChannel = { target: 'channel', target_id: channel.id }

  await write(['PATCH', rule.path, { enabled: false }], 200, {
    ...onRule,
    action: 'turned_off',
    details: { name },
  })
  await write(
    ['PATCH', rule.path, { message: { text: hidden }, wait_seconds: 60 }],
    200,
    {
      ...onRule,
      action: 'edited',
      details: { name, fields: ['wait_seconds', 'message'] },
    },
  )
  await write(['PATCH', rule.path, { enabled: true }], 200, {
    ...onRule,
    action: 'turned_on',
  })
  await write(['PATCH', rule.path, { name: '' }], 400)
  await write(
    [
      'PATCH',
      channel.path,
      { config: { url: receiverUrl, secret: newSecret } },
    ],
    200,
    {
      ...onChannel,
      action: 'edited',
      details: { name: 'Orders hook', fields: ['settings'] },
    },
  )
  await write(['PATCH', base, { name: 'New shop' }], 200, {
    target: 'product',
    action: 'edited',
    details: { name: 'New shop', fields: ['name'] },
  })
  await write(['PATCH', base, { name: 'New shop' }], 200)
  const onProduct = { target: 'product', target_id: productId }
  const listed = { keys: ['traits.first_name'], before: [] as string[] }
  await write(['PUT', `${base}/sensitive-keys`, listed], 200, {
    ...onProduct,
    action: 'edited',
    details: { fields: ['sensitive_keys'], added: listed.keys },
  })
  await write(
    [
      'PUT',
      `${base}/sensitive-keys`,
      { keys: listed.keys, before: listed.keys },
    ],
    200,
  )
  await write(['PUT', `${base}/sensitive-keys`, listed], 409)
  const kept = {
    event_days: 40,
    message_days: null,
    removes: { events: 0, messages: 0, flow_rows: 0 },
  }
  await write(['PUT', `${base}/retention`, kept], 200, {
    ...onProduct,
    action: 'edited',
    details: { fields: ['retention'], event_days: 40, message_days: 180 },
  })
  await write(['PUT', `${base}/retention`, kept], 200)

  const medium = `${base}/users/u_1/suppressions/email`
  const onUser = { target: 'user', target_id: null, user_id: 'u_1' }
  await write(['POST', medium], 200, {
    ...onUser,
    action: 'unsubscribed',
    details: { medium: 'email' },
  })
  await write(['POST', medium], 200)
  await write(['DELETE', medium], 200, { ...onUser, action: 'resubscribed' })
  await write(['DELETE', medium], 200)
  await write(['POST', `${base}/users/u_1/suppressions/fax`], 400)

  await write(['DELETE', `${base}/keys/${key.id}`], 200, {
    target: 'write_key',
    target_id: key.id,
    action: 'revoked',
    details: { name: 'Server' },
  })
  await write(['DELETE', `${base}/keys/${key.id}`], 200)
  const agentKey = agentKeysPath(productId, agent.key.id)
  await write(['DELETE', agentKey], 200, {
    target: 'agent_key',
    target_id: agent.key.id,
    action: 'revoked',
  })
  await write(['DELETE', agentKey], 200)

  await write(['DELETE', rule.path], 200, {
    ...onRule,
    action: 'deleted',
    details: { name },
  })
  await write(['DELETE', rule.path], 404)
  await write(['DELETE', channel.path], 200, {
    ...onChannel,
    action: 'deleted',
  })
  await write(['DELETE', `${base}/users/u_1`], 200, {
    target: 'user',
    action: 'deleted',
    user_id: null,
    details: {},
  })
  await write(['DELETE', `${base}/users/u_1`], 200)

  const stored = JSON.stringify(await changeRows(productId))
  for (const text of [secret, newSecret, hidden, key.secret, agent.secret]) {
    expect(stored).not.toContain(text)
  }
  // The keys' hashes neither.
  expect(stored).not.toMatch(/[0-9a-f]{64}/)

  expect((await call('DELETE', base, { session })).status).toBe(200)
  const last = (await changeRows(productId)).at(-1)
  expect(last).toMatchObject({ action: 'deleted', target_type: 'product' })
})

it('6.3: a write refused by a limit leaves no row', async () => {
  const setup = await newWebhookSetup()
  const { session, productId } = setup
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
     INSERT INTO rules (id, product_id, name, event_name, conditions, channel_id, message, enabled, created_at, updated_at)
     SELECT 'rule_full_' || i, ?1, 'Full', 'x', '[]', ?2, '{}', 0, 0, 0 FROM n`,
  )
    .bind(productId, setup.channelId)
    .run()
  for (let i = 0; i < 4; i++) await createKeyOk(session, productId)
  const before = await changeRows(productId)
  const rule = await call('POST', rulesPath(productId), {
    session,
    body: {
      name: 'One more',
      event_name: 'x',
      channel_id: setup.channelId,
      message: { text: 'Hi' },
    },
  })
  const key = await call('POST', `/api/products/${productId}/keys`, {
    session,
    body: { name: 'One more' },
  })
  expect([rule.status, key.status]).toEqual([409, 409])
  expect(await changeRows(productId)).toEqual(before)
})

it('6.3: a rule says who changed it last, a person or an agent; one from before the log says nobody', async () => {
  const setup = await newWebhookSetup()
  const { session, productId } = setup
  const { rule } = await editables(setup)
  const { key } = await createAgentKeyOk(setup)
  const lastOf = async () => {
    const list = await call('GET', rulesPath(productId), { session })
    const one = await call('GET', rule.path, { session })
    const [listed] = (await list.json<{ rules: { last_change: unknown }[] }>())
      .rules
    const read = (await one.json<{ rule: { last_change: unknown } }>()).rule
    expect(read).toEqual(listed)
    return listed?.last_change
  }
  const by = { type: 'person', name: await emailOf(session) }
  expect(await lastOf()).toEqual({ by, at: expect.any(String) })

  await updateRule(env, productId, { type: 'agent', id: key.id }, rule.id, {
    name: 'By an agent',
    revision: 1,
  })
  expect(await lastOf()).toMatchObject({
    by: { type: 'agent', name: key.name },
  })
  const refused = await patchRule(setup, rule.id, { name: 'X', revision: 1 })
  expect(await refused.json()).toMatchObject({
    error: { changed_by: { type: 'agent', name: key.name } },
  })

  await env.DB.prepare('DELETE FROM changes WHERE product_id = ?1')
    .bind(productId)
    .run()
  expect(await lastOf()).toBeNull()
  const unknown = await patchRule(setup, rule.id, { name: 'X', revision: 1 })
  expect(unknown.status).toBe(409)
  expect(await unknown.json()).toMatchObject({
    error: { changed_by: null, changed_at: expect.any(String) },
  })
})

it('6.3: the log is read by its own account only, 50 a page', async () => {
  const { session } = await login()
  const productId = await createProduct(session)
  for (let i = 0; i < 60; i++) {
    await insertRow('changes', {
      id: `chg_page_${i}`,
      product_id: productId,
      actor_type: 'person',
      actor_id: 'acc_gone',
      action: 'created',
      target_type: 'rule',
      // Pairs in one millisecond.
      created_at: 1000 + Math.floor(i / 2),
    })
  }
  const first = await changesOf({ session, productId })
  expect(first.changes).toHaveLength(50)
  const second = await changesOf(
    { session, productId },
    `?before=${first.next_before}`,
  )
  expect(second.next_before).toBeNull()
  const ids = [...first.changes, ...second.changes].map((change) => change.id)
  expect(new Set(ids).size).toBe(61)
  const other = await login()
  const path = `/api/products/${productId}/changes`
  expect((await call('GET', path, { session: other.session })).status).toBe(404)
  expect((await call('GET', path)).status).toBe(401)
})

it.each(['/api', '/v1'])(
  '6.4: deleting a user through %s keeps the rows about them, without the id and the details',
  async (through) => {
    const setup = await newWebhookSetup()
    const { session, productId } = setup
    const other = {
      ...setup,
      productId: await createProduct(session, 'Second shop'),
    }
    const userId = 'asha@example.com'
    const unsubscribe = (id: string, user: string) =>
      call('POST', `/api/products/${id}/users/${user}/suppressions/email`, {
        session,
      })
    await identifyOk(setup, userId, { first_name: 'Asha' })
    await unsubscribe(productId, userId)
    await unsubscribe(productId, 'u_other')
    await unsubscribe(other.productId, userId)
    const before = await changeRows(productId)
    const elsewhere = await changeRows(other.productId)

    const path = `users/${encodeURIComponent(userId)}`
    const response =
      through === '/api'
        ? await call('DELETE', `/api/products/${productId}/${path}`, {
            session,
          })
        : await call('DELETE', `/v1/${path}`, {
            headers: { authorization: `Bearer ${setup.key}` },
          })
    expect(response.status).toBe(200)

    const after = await changeRows(productId)
    expect(JSON.stringify(after)).not.toContain(userId)
    expect(after.slice(0, before.length)).toEqual(
      before.map((row) =>
        row.user_id === userId ? { ...row, user_id: null, details: null } : row,
      ),
    )
    // A person's delete is in the log, a call of the customer's own app is not.
    expect(after.length - before.length).toBe(through === '/api' ? 1 : 0)
    expect(await changeRows(other.productId)).toEqual(elsewhere)
  },
)

it('6.4: calls of the customer’s own app are not in the log', async () => {
  const setup = await newWebhookSetup()
  const before = await changeRows(setup.productId)
  const body = { user_id: 'u_1', medium: 'email' }
  expect((await v1(setup, 'unsubscribe', body)).status).toBe(200)
  expect((await v1(setup, 'resubscribe', body)).status).toBe(200)
  expect(await changeRows(setup.productId)).toEqual(before)
})

it('6.4 and G6: the prune removes changes past DELIVERY_RETENTION_DAYS and those whose product is gone', async () => {
  const { session } = await login()
  const productId = await createProduct(session)
  const now = Date.now() + 300 * day
  const seed = (id: string, product: string, at: number) =>
    insertRow('changes', {
      id,
      product_id: product,
      actor_type: 'person',
      actor_id: 'acc_1',
      action: 'edited',
      target_type: 'rule',
      target_id: 'rule_1',
      created_at: at,
    })
  await seed('chg_179', productId, now - 179 * day)
  await seed('chg_181', productId, now - 181 * day)
  await seed('chg_orphan', 'prod_gone', now)
  const removed = await prune(env, now)
  expect(removed.changes).toBeGreaterThanOrEqual(3)
  expect((await changeRows(productId)).map((row) => row.id)).toEqual([
    'chg_179',
  ])
  expect(await changeRows('prod_gone')).toEqual([])
})

it('6.3: a connect the provider refuses leaves no row, and the channel list gives the revision to send back', async () => {
  const setup = await newWebhookSetup()
  const { session, productId } = setup
  const before = await changeRows(productId)
  setup.receiver.reply(500)
  expect((await connectWebhook(session, productId)).status).toBe(422)
  expect(await changeRows(productId)).toEqual(before)
  expect(await listChannels(session, productId)).toMatchObject([
    { id: setup.channelId, revision: 1 },
  ])
})
