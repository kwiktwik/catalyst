import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { call } from './api'
import { prune as pruneBefore } from './fixtures/prune-before-flows'
import { createFlowOk, type Owner, seedRun } from './flows'
import {
  idsLeft,
  insertRow,
  productCounts,
  productRows,
  seedEvent,
} from './retention'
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

it('9.10: the prune keeps the trigger event of an active run, and removes runs that are long over or have no event', async () => {
  const setup = await newWebhookSetup()
  const { productId } = setup
  const day = 24 * 60 * 60 * 1000
  const now = Date.now()
  const run = async (
    id: string,
    status: string,
    updatedAt: number,
    eventAt: number | null,
  ) => {
    const eventId = `evt_${id}`
    if (eventAt !== null) await seedEvent(productId, eventId, eventAt)
    await insertRow('flow_runs', {
      id: `${productId}_${id}`,
      product_id: productId,
      flow_id: `flow_${productId}`,
      version_id: 'v1',
      event_id: eventId,
      user_id: 'u_1',
      entry: 'every_time',
      status,
      due_at: status === 'active' ? updatedAt : null,
      created_at: updatedAt,
      updated_at: updatedAt,
    })
    for (const step of ['s1', 's2']) {
      await insertRow('flow_run_steps', {
        run_id: `${productId}_${id}`,
        step_id: step,
        product_id: productId,
        user_id: 'u_1',
        result: 'done',
        created_at: updatedAt,
      })
    }
  }
  // Held since long ago, while flows were off.
  await run('held', 'active', now - 200 * day, now - 200 * day)
  await run('recent', 'finished', now - 20 * day, now - 21 * day)
  await run('old', 'ended', now - 45 * day, now - 1)
  await run('orphan', 'active', now - day, null)
  const left = async () => {
    const rows = await productRows(productId)
    return {
      runs: rows.flow_runs?.map((row) => String(row.id).split('_').at(-1)),
      steps: rows.flow_run_steps?.length,
    }
  }

  // At 2 rows a batch and 3 a table, a run never goes before its steps.
  const vars = { ...env, DELIVERY_RETENTION_DAYS: '40' }
  await prune(vars, now, { batchRows: 2, rowsPerTable: 3 })
  expect(await left()).toEqual({ runs: ['held', 'recent', 'orphan'], steps: 5 })
  await prune(vars, now)
  expect(await left()).toEqual({ runs: ['held', 'recent'], steps: 4 })
  expect(await idsLeft('events', productId)).toEqual([
    'evt_held',
    'evt_old',
    'evt_recent',
  ])

  // Over at last, its event and then the run may go.
  await env.DB.prepare(
    "UPDATE flow_runs SET status = 'finished', due_at = NULL, updated_at = ?2 WHERE id = ?1",
  )
    .bind(`${productId}_held`, now)
    .run()
  await prune(vars, now)
  expect(await idsLeft('events', productId)).toEqual(['evt_old', 'evt_recent'])
  expect(await left()).toEqual({ runs: ['recent'], steps: 2 })
})
