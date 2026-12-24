import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { call } from './api'
import { prune as pruneBefore } from './fixtures/prune-before-flows'
import { createFlowOk, type Owner, seedRun } from './flows'
import { insertRow, productCounts, productRows } from './retention'
import { newWebhookSetup } from './rules'

/** KWIK-2174 8.4 (G2, G6): the flow tables in the nightly prune, before and after a rollback, and in delete-a-user. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const flowTables = ['flows', 'flow_versions', 'flow_runs', 'flow_run_steps']

async function flowCounts(productId: string) {
  const counts = await productCounts(productId)
  return flowTables.map((table) => counts[table])
}

async function newFlowProduct() {
  const setup = await newWebhookSetup()
  const flow = await createFlowOk(setup)
  await seedRun(setup.productId, flow.id, 'u_1')
  await seedRun(setup.productId, flow.id, 'u_2')
  return { ...setup, flowId: flow.id }
}

async function deleteProduct({ session, productId }: Owner) {
  const response = await call('DELETE', `/api/products/${productId}`, {
    session,
  })
  expect(response.status).toBe(200)
}

function productLeft(productId: string) {
  return env.DB.prepare('SELECT 1 AS hit FROM products WHERE id = ?1')
    .bind(productId)
    .first()
}

it("8.4: the prune removes a deleted product's flows and leaves the others", async () => {
  const gone = await newFlowProduct()
  const kept = await newFlowProduct()
  await deleteProduct(gone)
  const removed = await prune(env, Date.now())
  expect(removed).toMatchObject({
    flows: 1,
    flow_versions: 2,
    flow_runs: 2,
    flow_run_steps: 2,
  })
  expect(await flowCounts(gone.productId)).toEqual([0, 0, 0, 0])
  expect(await productLeft(gone.productId)).toBeNull()
  expect(await flowCounts(kept.productId)).toEqual([1, 2, 2, 2])
})

it('8.4: the prune from before the flow tables still finishes, and the next one removes what it left', async () => {
  const gone = await newFlowProduct()
  const kept = await newFlowProduct()
  await deleteProduct(gone)
  const now = Date.now()

  const removed = await pruneBefore(env, now)
  expect(removed).toMatchObject({ products: 1 })
  expect(await productLeft(gone.productId)).toBeNull()
  expect(await flowCounts(gone.productId)).toEqual([1, 2, 2, 2])
  const last = await env.DB.prepare(
    "SELECT value FROM meta WHERE key = 'prune_last_run_at'",
  ).first<{ value: string }>()
  expect(last?.value).toBe(String(now))

  await prune(env, now)
  expect(await flowCounts(gone.productId)).toEqual([0, 0, 0, 0])
  expect(await flowCounts(kept.productId)).toEqual([1, 2, 2, 2])
})

it('8.4: deleting a user takes them out of every flow of this product only', async () => {
  const setup = await newFlowProduct()
  const other = await newFlowProduct()
  const otherBefore = await productRows(other.productId)
  const response = await call(
    'DELETE',
    `/api/products/${setup.productId}/users/u_1`,
    { session: setup.session },
  )
  expect(response.status).toBe(200)
  const rows = await productRows(setup.productId)
  expect(rows.flow_runs?.map((row) => row.user_id)).toEqual(['u_2'])
  expect(rows.flow_run_steps?.map((row) => row.user_id)).toEqual(['u_2'])
  expect(rows.flows).toHaveLength(1)
  expect(await productRows(other.productId)).toEqual(otherBefore)
  // They were only in a flow, and the log still says that someone was deleted.
  expect(rows.changes?.at(-1)).toMatchObject({
    action: 'deleted',
    target_type: 'user',
    user_id: null,
  })
})

it('8.1: one person has one active run in a flow that takes them once at a time', async () => {
  const setup = await newFlowProduct()
  await expect(seedRun(setup.productId, setup.flowId, 'u_1')).rejects.toThrow(
    /UNIQUE/,
  )
  const second = (id: string, values: Record<string, string>) =>
    insertRow('flow_runs', {
      id: `${id}_${setup.flowId}`,
      product_id: setup.productId,
      flow_id: setup.flowId,
      version_id: 'v1',
      event_id: id,
      user_id: 'u_1',
      entry: 'once_at_a_time',
      status: 'active',
      created_at: 1,
      updated_at: 1,
      ...values,
    })
  // Neither a finished run nor one that may repeat stands in the way.
  await second('finished', { status: 'finished' })
  await second('repeat_1', { entry: 'every_time' })
  await second('repeat_2', { entry: 'every_time' })
})
