import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { app } from '../src/worker/app'
import { prune } from '../src/worker/pipeline/prune'
import { call, createKeyOk, ping } from './api'
import { createFlowOk, flowsOn, seedRun } from './flows'
import { connect, startGraph } from './graph'
import { eventRows, track } from './ingest'
import { createAgentKeyOk, mcpFor } from './mcp'
import { insertRow, productCounts, productTables } from './retention'
import {
  createRuleOk,
  drainAll,
  newWebhookSetup,
  type RuleJson,
  type Setup,
} from './rules'
import { identifyOk, v1 } from './unsubscribe'
import {
  clearDeliveries,
  dispatchAt,
  hour,
  onlyDelivery,
  tickAt,
  trackOk,
} from './waits'

/** KWIK-1734 T6 (R6) and T7 (R7): after `DELETE /api/products/:id`, and after the next prune. */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function waitingRule(setup: Setup): Promise<RuleJson> {
  return createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    message: { text: 'Your cart is waiting' },
  })
}

/** An agent's request that waits for a person. */
async function askToDelete(setup: Setup): Promise<string> {
  const mcp = await mcpFor(setup, 'build')
  const { json } = await mcp.tool('delete_person', { user_id: 'u_1' })
  expect(json.status).toBe('needs_approval')
  return String(json.approval_id)
}

async function deleteProduct(setup: Setup): Promise<void> {
  const response = await call('DELETE', `/api/products/${setup.productId}`, {
    session: setup.session,
  })
  expect(response.status).toBe(200)
}

it('T6: a deleted product leaves the list, its /api routes answer 404 and its key 401', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const setup = await newWebhookSetup()
  const { session, productId } = setup
  const rule = await waitingRule(setup)
  const key = await createKeyOk(session, productId, 'Second key')
  const agentKey = await createAgentKeyOk(setup)
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await identifyOk(setup, 'u_2', {})
  await drainAll(setup)
  const delivery = await onlyDelivery(productId)
  // Only some kinds have a templates or a callback route to read.
  startGraph()
  const connected = await connect(setup)
  expect(connected.status).toBe(201)
  const { channel } = (await connected.json()) as { channel: { id: string } }

  // Every route the app has under a product, with real ids in the path.
  const params: Record<string, string> = {
    id: productId,
    userId: 'u_1',
    medium: 'email',
    keyId: key.id,
    agentKeyId: agentKey.key.id,
    channelId: setup.channelId,
    ruleId: rule.id,
    deliveryId: delivery.id,
    approvalId: await askToDelete(setup),
    flowId: (await createFlowOk(setup)).id,
    stepId: 'wait',
  }
  const routes = [
    ...new Set(
      app.routes
        .filter((r) => r.method !== 'ALL')
        .filter((r) => r.path.startsWith('/api/products/:id'))
        .map((r) => `${r.method} ${r.path}`),
    ),
  ].map((route) => {
    const [method = '', pattern = ''] = route.split(' ')
    const path = pattern.replace(/:(\w+)/g, (_, name: string) => {
      const value =
        name === 'channelId' && /\/(templates|callback)$/.test(pattern)
          ? channel.id
          : params[name]
      if (!value) throw new Error(`no test value for :${name} in ${pattern}`)
      return value
    })
    // What a merge would move is about two people.
    const query =
      method === 'GET' && pattern.endsWith('/merge') ? '?into_user_id=u_2' : ''
    return { method, path: path + query }
  })
  const answer = async ({ method, path }: (typeof routes)[number]) => {
    const body = method === 'GET' || method === 'DELETE' ? undefined : {}
    const response = await call(method, path, {
      session,
      body,
      // With every preview feature on, so that all routes are there.
      env: flowsOn,
    })
    return `${response.status} ${method} ${path}`
  }
  const reads = routes.filter((route) => route.method === 'GET')
  expect(reads.length).toBeGreaterThan(5)
  for (const route of reads) expect(await answer(route)).toMatch(/^200 /)

  // Warm the key cache, so the delete has to outlive it.
  const bearer = `Bearer ${setup.key}`
  expect((await ping(bearer)).status).toBe(200)

  await deleteProduct(setup)

  const list = await call('GET', '/api/products', { session })
  expect(await list.json()).toEqual({ products: [] })
  for (const route of routes) expect(await answer(route)).toMatch(/^404 /)

  vi.advanceTimersByTime(60_001)
  expect((await ping(bearer)).status).toBe(401)
  expect((await ping(`Bearer ${key.secret}`)).status).toBe(401)
  const tracked = await track(setup, { event: 'late', user_id: 'u_1' })
  expect(tracked.status).toBe(401)
  expect(setup.queue.take()).toEqual([])
})

it('T6: an event accepted while the key is still cached is not stored', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const setup = await newWebhookSetup()
  expect((await ping(`Bearer ${setup.key}`)).status).toBe(200)
  await trackOk(setup, { event: 'late', user_id: 'u_1' })
  await deleteProduct(setup)
  await drainAll(setup)
  expect(await eventRows(setup.productId)).toEqual([])
})

it('T6: a delivery that was waiting makes no request after its tick', async () => {
  const gone = await newWebhookSetup()
  const kept = await newWebhookSetup()
  for (const setup of [gone, kept]) {
    await waitingRule(setup)
    await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
    await drainAll(setup)
    expect((await onlyDelivery(setup.productId)).status).toBe('scheduled')
  }
  await deleteProduct(gone)

  // Both setups' requests land on the later receiver.
  const due = Date.now() + 2 * hour
  await dispatchAt(kept, (await tickAt(kept, due)).ids, due)
  expect(kept.receiver.received).toHaveLength(1)
  expect(gone.receiver.received).toHaveLength(0)
  expect((await onlyDelivery(kept.productId)).status).toBe('sent')
  expect(await onlyDelivery(gone.productId)).toMatchObject({
    status: 'skipped',
    reason: 'rule_off',
    sent_at: null,
  })
})

/** At least one row in every table that holds a product's rows. */
async function fillProduct(setup: Setup): Promise<void> {
  const events = {
    session: setup.session,
    body: {
      url: 'https://app.example.com/message-events',
      secret: 'events_secret_0123456789',
    },
  }
  const path = `/api/products/${setup.productId}/message-events`
  expect((await call('PUT', path, events)).status).toBe(200)
  const cap = { session: setup.session, body: { messages: 3, days: 7 } }
  const capPath = `/api/products/${setup.productId}/message-caps/email`
  expect((await call('PUT', capPath, cap)).status).toBe(200)
  await createAgentKeyOk(setup)
  await waitingRule(setup)
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hello' },
  })
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await trackOk(setup, { event: 'signed_up', user_id: 'u_2' })
  await drainAll(setup)
  const body = { user_id: 'u_1', medium: 'email' }
  expect((await v1(setup, 'unsubscribe', body)).status).toBe(200)
  const addresses = { addresses: ['asha@example.com'], medium: 'email' }
  expect((await v1(setup, 'unsubscribe', addresses)).status).toBe(200)
  await insertRow('channel_tries', {
    product_id: setup.productId,
    channel_id: setup.channelId,
    span: 60_000,
    start: Date.now(),
    tries: 1,
  })
  await insertRow('bounced_addresses', {
    product_id: setup.productId,
    medium: 'email',
    address: 'asha@example.com',
    reason: 'No such mailbox.',
    bounced_at: Date.now(),
  })
  await insertRow('provider_resumes', {
    product_id: setup.productId,
    medium: 'whatsapp',
    user_id: 'u_1',
    at: Date.now(),
  })
  await insertRow('user_merges', {
    id: `mrg_${setup.productId}`,
    product_id: setup.productId,
    user_id: 'guest_1',
    into_user_id: 'u_1',
    merged_at: Date.now(),
    finished_at: Date.now(),
  })
  await insertRow('product_moves', {
    id: `mov_${setup.productId}`,
    product_id: setup.productId,
    to_account_id: 'acc_other',
    created_at: Date.now(),
    expires_at: Date.now() + 24 * hour,
  })
  await askToDelete(setup)
  await seedRun(setup.productId, (await createFlowOk(setup)).id, 'u_1')
}

it('T7: one prune after a product delete leaves 0 rows of it in every table, and the second product as it was', async () => {
  // The schema is the list; these are the ones the issue names.
  expect(productTables.map(({ table }) => table)).toEqual(
    expect.arrayContaining([
      'write_keys',
      'agent_keys',
      'events',
      'event_names',
      'profiles',
      'channels',
      'rules',
      'deliveries',
      'suppressions',
      'products',
    ]),
  )

  const gone = await newWebhookSetup()
  const kept = await newWebhookSetup()
  await fillProduct(gone)
  await fillProduct(kept)
  const zero = Object.fromEntries(productTables.map(({ table }) => [table, 0]))
  for (const { productId } of [gone, kept]) {
    // A table added later fails here until `fillProduct` puts a row in it.
    const counts = await productCounts(productId)
    const empty = Object.keys(counts).filter((table) => counts[table] === 0)
    expect(empty, 'tables with no seeded row').toEqual([])
  }
  const goneBefore = await productCounts(gone.productId)
  const keptBefore = await productCounts(kept.productId)

  // A prune of live products removes none of this.
  await prune(env, Date.now())
  expect(await productCounts(gone.productId)).toEqual(goneBefore)

  await deleteProduct(gone)
  await prune(env, Date.now())
  expect(await productCounts(gone.productId)).toEqual(zero)
  expect(await productCounts(kept.productId)).toEqual(keptBefore)
})
