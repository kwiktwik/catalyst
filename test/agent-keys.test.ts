import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { call, createProduct, login } from './api'
import {
  type AgentKey,
  agentKeysPath,
  connectMcp,
  createAgentKey,
  createAgentKeyOk,
} from './mcp'
import { insertRow } from './retention'

/** KWIK-2171 5.3: a person makes, sees and revokes the keys of `/mcp`. */

afterEach(() => {
  vi.useRealTimers()
})

async function newOwner() {
  const { session } = await login()
  return { session, productId: await createProduct(session) }
}

async function listKeys(owner: { session: string; productId: string }) {
  const response = await call('GET', agentKeysPath(owner.productId), {
    session: owner.session,
  })
  expect(response.status).toBe(200)
  const text = await response.text()
  return { text, keys: (JSON.parse(text) as { keys: AgentKey[] }).keys }
}

it('5.3: the key is returned once, and D1 and the list hold only its hash and last 4 characters', async () => {
  const owner = await newOwner()
  const { key, secret } = await createAgentKeyOk(owner)
  if (!env.AGENTS_SIGN_IN) expect(secret).toMatch(/^ca_[A-Za-z0-9_-]{43}$/)
  expect(key).toMatchObject({
    // One that signed in has no key.
    last4: env.AGENTS_SIGN_IN ? null : secret.slice(-4),
    access: 'read',
    last_used_at: null,
    revoked_at: null,
  })
  const { text, keys } = await listKeys(owner)
  expect(keys).toEqual([key])
  expect(text).not.toContain(secret)
  const { results } = await env.DB.prepare('SELECT * FROM agent_keys').all()
  expect(JSON.stringify(results)).not.toContain(secret)
})

it.each([
  [{ access: 'read' }, 'invalid_name'],
  [{ name: ' ', access: 'read' }, 'invalid_name'],
  [{ name: 'x'.repeat(101), access: 'read' }, 'invalid_name'],
  [{ name: 'Claude' }, 'invalid_access'],
  [{ name: 'Claude', access: 'approve' }, 'invalid_access'],
])('5.3: %j is refused with %s', async (body, code) => {
  const response = await createAgentKey(await newOwner(), body)
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: { code } })
})

it('5.3: ten keys at most are active, also when they are made at once', async () => {
  const owner = await newOwner()
  const answers = await Promise.all(
    Array.from({ length: 12 }, () => createAgentKey(owner)),
  )
  const statuses = answers.map((answer) => answer.status)
  expect(statuses.filter((status) => status === 201)).toHaveLength(10)
  expect(statuses.filter((status) => status === 409)).toHaveLength(2)
  const { keys } = await listKeys(owner)
  const revoke = await call(
    'DELETE',
    agentKeysPath(owner.productId, keys[0]?.id),
    { session: owner.session },
  )
  expect(revoke.status).toBe(200)
  expect((await createAgentKey(owner)).status).toBe(201)
})

it('5.3: "last used" is set by a call, and written at most once a minute', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const owner = await newOwner()
  const { secret } = await createAgentKeyOk(owner)
  const lastUsed = async () => (await listKeys(owner)).keys[0]?.last_used_at
  const mcp = await connectMcp(secret)
  const first = await lastUsed()
  expect(first).toMatch(/^\d{4}-/)
  vi.advanceTimersByTime(30_000)
  await mcp.tool('check_setup')
  expect(await lastUsed()).toBe(first)
  vi.advanceTimersByTime(31_000)
  await mcp.tool('check_setup')
  expect(Date.parse((await lastUsed()) ?? '')).toBe(
    Date.parse(first ?? '') + 61_000,
  )
})

it('5.3: another account cannot list, make or revoke the keys of a product', async () => {
  const owner = await newOwner()
  const { key, secret } = await createAgentKeyOk(owner)
  const other = await newOwner()
  const { session } = other
  const path = agentKeysPath(owner.productId)
  expect((await call('GET', path, { session })).status).toBe(404)
  expect(
    (await createAgentKey({ session, productId: owner.productId })).status,
  ).toBe(404)
  for (const productId of [owner.productId, other.productId]) {
    const revoke = await call('DELETE', agentKeysPath(productId, key.id), {
      session,
    })
    expect(revoke.status).toBe(404)
  }
  expect((await (await connectMcp(secret)).tool('check_setup')).isError).toBe(
    false,
  )
})

it('G6: the prune removes agent keys whose product is already gone, and no others', async () => {
  const owner = await newOwner()
  const { key } = await createAgentKeyOk(owner)
  await insertRow('agent_keys', {
    id: 'agk_orphan',
    product_id: 'prod_gone',
    name: 'Left behind',
    key_hash: 'x',
    last4: 'xxxx',
    access: 'read',
    created_at: 0,
  })
  await prune(env, Date.now())
  const { results } = await env.DB.prepare(
    'SELECT id FROM agent_keys WHERE id IN (?1, ?2)',
  )
    .bind('agk_orphan', key.id)
    .all()
  expect(results).toEqual([{ id: key.id }])
})
