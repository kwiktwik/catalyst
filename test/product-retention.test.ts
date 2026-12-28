import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { limits } from '../src/worker/limits'
import { prune } from '../src/worker/pipeline/prune'
import { nextPruneAt } from '../src/worker/services/retention'
import { call, createProduct, login } from './api'
import { mcpFor } from './mcp'
import {
  idsLeft,
  insertRow,
  productCounts,
  seedDelivery,
  seedEvent,
} from './retention'
import { day } from './waits'

/** KWIK-2551: a product keeps its events and messages for fewer days than the deployment (docs/RETENTION.md, "Fewer days for one product"). `wrangler.jsonc` sets 90 and 180. */

afterEach(() => {
  vi.unstubAllGlobals()
})

// Storage is shared by the tests of one file, and a prune reads every product.
beforeEach(async () => {
  await env.DB.batch(
    [
      'deliveries',
      'events',
      'flow_runs',
      'flow_run_steps',
      'flow_holdouts',
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  )
})

type Owner = { session: string; productId: string }
type Removes = { events: number; messages: number; flow_rows: number }
const none: Removes = { events: 0, messages: 0, flow_rows: 0 }

async function newOwner(): Promise<Owner> {
  const { session } = await login()
  return { session, productId: await createProduct(session) }
}

async function ask(owner: Owner, method: string, path = '', body?: unknown) {
  const response = await call(
    method,
    `/api/products/${owner.productId}/retention${path}`,
    { session: owner.session, body },
  )
  return {
    status: response.status,
    json: (await response.json()) as Record<string, unknown> & {
      error: { code: string; message: string }
    },
  }
}

const save = (
  owner: Owner,
  event_days: number | null,
  message_days: number | null,
  removes = none,
) => ask(owner, 'PUT', '', { event_days, message_days, removes })

async function removesOf(owner: Owner, events: number, messages: number) {
  const { status, json } = await ask(
    owner,
    'GET',
    `/removes?event_days=${events}&message_days=${messages}`,
  )
  expect(status).toBe(200)
  return json as unknown as { removes: Removes; at: string }
}

/** The night the numbers are about. */
const night = nextPruneAt(Date.now())
const ago = (days: number) => night - days * day

/** A flow, one run that is over with a step, one that is active, and one person held out, all from `days` ago. */
async function seedFlow(productId: string, days: number) {
  const at = ago(days)
  const flowId = `flow_${productId}`
  await insertRow('flows', {
    id: flowId,
    product_id: productId,
    name: 'Cart',
    status: 'on',
    draft: '{}',
    created_at: at,
    updated_at: at,
  })
  for (const status of ['finished', 'active']) {
    const id = `${status}_${productId}`
    await seedEvent(productId, `evt_${status}`, at)
    await insertRow('flow_runs', {
      id,
      product_id: productId,
      flow_id: flowId,
      version_id: 'v',
      event_id: `evt_${status}`,
      user_id: 'u_1',
      entry: 'every_time',
      status,
      created_at: at,
      updated_at: at,
    })
    await insertRow('flow_run_steps', {
      run_id: id,
      step_id: 's1',
      product_id: productId,
      user_id: 'u_1',
      result: 'done',
      created_at: at,
    })
  }
  await insertRow('flow_holdouts', {
    id: `hold_${productId}`,
    product_id: productId,
    flow_id: flowId,
    event_id: 'evt_held',
    user_id: 'u_2',
    created_at: at,
  })
}

async function seed(productId: string) {
  for (const days of [30, 32, 60, 91]) {
    await seedEvent(productId, `e_${days}`, ago(days))
    await seedDelivery(productId, `m_${days}_${productId}`, 'sent', ago(days))
  }
  // Still to be sent, so its old event stays too.
  await seedEvent(productId, 'e_waits', ago(60))
  await seedDelivery(productId, `m_waits_${productId}`, 'scheduled', ago(60), {
    eventId: 'e_waits',
  })
  await seedFlow(productId, 60)
}

it('takes 31 days up to the deployment’s, and refuses 30, more, and what is no number', async () => {
  const owner = await newOwner()
  const messageOf = async (events: unknown, messages: unknown) => {
    const { status, json } = await save(
      owner,
      events as number,
      messages as number,
    )
    return [status, json.error?.message]
  }
  const events = 'Keep events for 31 to 90 days, or leave this empty for 90.'
  const messages =
    'Keep messages for 31 to 180 days, or leave this empty for 180.'
  expect(await messageOf(30, null)).toEqual([400, events])
  expect(await messageOf(91, null)).toEqual([400, events])
  expect(await messageOf(null, 30)).toEqual([400, messages])
  expect(await messageOf(null, 181)).toEqual([400, messages])
  expect(await messageOf(31.5, null)).toEqual([
    400,
    'Enter the days as a whole number.',
  ])
  // The number of rows of days that cannot be saved is not counted either.
  expect((await ask(owner, 'GET', '/removes?event_days=30')).status).toBe(400)
  expect((await ask(owner, 'GET', '/removes?event_days=x')).status).toBe(400)

  expect((await ask(owner, 'GET')).json).toEqual({
    event_days: 90,
    message_days: 180,
    own: { event_days: null, message_days: null },
    most: { event_days: 90, message_days: 180 },
    least: 31,
  })
  expect((await save(owner, 31, 31)).json).toMatchObject({
    event_days: 31,
    message_days: 31,
    own: { event_days: 31, message_days: 31 },
  })
  expect((await save(owner, 90, 180)).status).toBe(200)
  // Empty again: as long as the deployment does.
  expect((await save(owner, null, null)).json).toMatchObject({
    event_days: 90,
    message_days: 180,
    own: { event_days: null, message_days: null },
  })
})

it('a deployment that keeps less later wins over what a product set', async () => {
  const owner = await newOwner()
  expect((await save(owner, 80, 170)).status).toBe(200)
  const response = await call(
    'GET',
    `/api/products/${owner.productId}/settings`,
    {
      session: owner.session,
      env: {
        ...env,
        EVENT_RETENTION_DAYS: '40',
        DELIVERY_RETENTION_DAYS: '50',
      },
    },
  )
  expect(await response.json()).toMatchObject({
    retention: { event_days: 40, delivery_days: 50 },
  })
})

it('says how many rows go, removes exactly those in the night, and none of another product', async () => {
  const less = await newOwner()
  const other = await newOwner()
  await seed(less.productId)
  await seed(other.productId)

  const { removes, at } = await removesOf(less, 31, 40)
  expect(Date.parse(at)).toBe(night)
  // Events of 32, 60 and 91 days and the one of the finished run; messages of
  // 60 and 91; of the flow a run, its step and the one held out.
  expect(removes).toEqual({ events: 4, messages: 2, flow_rows: 3 })
  // Looking changes nothing.
  expect((await ask(less, 'GET')).json).toMatchObject({ event_days: 90 })

  const before = await productCounts(less.productId)
  expect((await save(less, 31, 40, removes)).status).toBe(200)
  await prune(env, night)
  const after = await productCounts(less.productId)
  const gone = (table: string) => (before[table] ?? 0) - (after[table] ?? 0)
  expect({
    events: gone('events'),
    messages: gone('deliveries'),
    flow_rows:
      gone('flow_runs') + gone('flow_run_steps') + gone('flow_holdouts'),
  }).toEqual(removes)
  expect(await idsLeft('events', less.productId)).toEqual([
    'e_30',
    'e_waits',
    'evt_active',
  ])
  expect(await idsLeft('deliveries', less.productId)).toEqual(
    ['m_30', 'm_32', 'm_waits'].map((id) => `${id}_${less.productId}`),
  )

  // The other one keeps what the deployment does: only the event of 91 days went.
  expect(await idsLeft('events', other.productId)).toEqual([
    'e_30',
    'e_32',
    'e_60',
    'e_waits',
    'evt_active',
    'evt_finished',
  ])
  expect(await productCounts(other.productId)).toMatchObject({
    deliveries: 5,
    flow_runs: 2,
    flow_run_steps: 2,
    flow_holdouts: 1,
  })
})

it('removes them also in a night that has more to remove than its cap', async () => {
  const other = await newOwner()
  const less = await newOwner()
  for (const id of ['a', 'b', 'c']) {
    await seedEvent(other.productId, id, ago(100))
    await seedDelivery(other.productId, `m_${id}`, 'sent', ago(200))
  }
  await seedEvent(less.productId, 'e_40', ago(40))
  await seedDelivery(less.productId, 'm_40', 'sent', ago(40))
  const { removes } = await removesOf(less, 31, 31)
  expect((await save(less, 31, 31, removes)).status).toBe(200)
  await prune(env, night, { batchRows: 1, rowsPerTable: 2 })
  expect(await idsLeft('events', less.productId)).toEqual([])
  expect(await idsLeft('deliveries', less.productId)).toEqual([])
  // The others go on the next night.
  expect(await idsLeft('events', other.productId)).toHaveLength(2)
})

it('saves nothing when more rows would go than the person saw', async () => {
  const owner = await newOwner()
  await seedEvent(owner.productId, 'e_1', ago(60))
  const { removes } = await removesOf(owner, 31, 31)
  expect(removes).toEqual({ ...none, events: 1 })
  await seedEvent(owner.productId, 'e_2', ago(60))
  const { status, json } = await save(owner, 31, 31, removes)
  expect([status, json.error.code]).toEqual([409, 'count_changed'])
  expect(json.error).toMatchObject({ removes: { ...none, events: 2 } })
  expect((await ask(owner, 'GET')).json).toMatchObject({
    own: { event_days: null, message_days: null },
  })
  const without = await ask(owner, 'PUT', '', {
    event_days: 31,
    message_days: 31,
  })
  expect(without.status).toBe(400)
})

it('is logged with the days, once for each save that changed them, and an agent reads them', async () => {
  const owner = await newOwner()
  expect((await save(owner, 31, null)).status).toBe(200)
  expect((await save(owner, 31, null)).status).toBe(200)
  const response = await call(
    'GET',
    `/api/products/${owner.productId}/changes`,
    { session: owner.session },
  )
  const { changes } = (await response.json()) as { changes: object[] }
  expect(changes).toMatchObject([
    {
      action: 'edited',
      target: 'product',
      by: { type: 'person' },
      details: { fields: ['retention'], event_days: 31, message_days: 180 },
    },
    { action: 'created' },
  ])
  const mcp = await mcpFor(owner)
  expect((await mcp.tool('check_setup')).json).toMatchObject({
    sensitive_keys: [],
    kept_days: { events: 31, messages: 180 },
  })
})

it('the fewest days outlast everything that looks back at a product’s own rows', () => {
  const least = limits.minRetentionDays
  const days = (seconds: number) => seconds / (24 * 60 * 60)
  expect(days(limits.waitSeconds.max)).toBeLessThan(least)
  expect(days(limits.pathWaitSeconds)).toBeLessThan(least)
  expect(days(limits.noReentrySeconds.max)).toBeLessThan(least)
  expect(limits.goalDays.max).toBeLessThan(least)
  expect(limits.messageCap.days.max).toBeLessThan(least)
  expect(limits.flowPeopleDays).toBeLessThan(least)
})
