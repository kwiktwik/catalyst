import { env } from 'cloudflare:test'
import { beforeEach, expect, it } from 'vitest'
import { tick } from '../src/worker/pipeline'
import { clearRuns, watchedDb } from './flows'
import { newSendIngest, type SendIngest } from './rules'
import { clearDeliveries, hour } from './waits'

/**
 * KWIK-2579: a claim must not read every waiting row for each page of 100.
 * Allowed hours give very many messages the same `due_at`; this counts the
 * rows D1 says the claims read, and that each row still goes out once.
 */

const now = Date.UTC(2026, 11, 20, 9, 0, 0)
const due = 1500
const later = 3000

let setup: SendIngest
let rowsRead: Record<'deliveries' | 'flow_runs', number>

beforeEach(async () => {
  await clearDeliveries()
  await clearRuns()
  setup = await newSendIngest()
  rowsRead = { deliveries: 0, flow_runs: 0 }
})

/** The Worker's env, adding up the rows its claims read. */
const counting = () =>
  watchedDb({ ...setup.env, PREVIEW_FEATURES: 'flows' }, async (run, sql) => {
    const result = await run()
    if (sql.startsWith("UPDATE deliveries SET status = 'queued'"))
      rowsRead.deliveries += (result as D1Result).meta.rows_read
    if (sql.startsWith('UPDATE flow_runs SET lease_until'))
      rowsRead.flow_runs += (result as D1Result).meta.rows_read
    return result
  })

/** `due` rows at one moment and `later` ones that still wait. */
const numbers = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${due + later - 1})`
const dueAt = `iif(i < ${due}, ${now - 1000}, ${now + hour})`

async function claimAll() {
  const ids: string[] = []
  const counts: number[] = []
  for (let i = 0; i < 2; i++) {
    const result = await tick(counting(), now + i)
    counts.push(result.published + result.runs)
    for (const queue of [setup.sends, setup.queue])
      ids.push(...(queue.take() as Array<{ id: string }>).map((m) => m.id))
  }
  expect(counts).toEqual([1000, 500])
  expect(ids).toHaveLength(due)
  expect(new Set(ids).size).toBe(due)
}

it.each([
  ['rules', 'NULL'],
  ['flows', "'run_' || i"],
])(
  'messages of %s: 1500 due at one moment are claimed once each, without reading them all for every page',
  async (_, runId) => {
    await env.DB.prepare(
      `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, created_at, updated_at, flow_run_id, flow_step_id)
     ${numbers} SELECT 'dlv_' || i, ?1, 'r_1', 'evt_' || i, 'u_' || i, 'c_1', 'scheduled', ${dueAt}, 0, 0, 0, ${runId}, NULL FROM n`,
    )
      .bind(setup.productId)
      .run()
    await claimAll()
    // About 5 a message. When every page read the whole pile it was over 60.
    expect(rowsRead.deliveries).toBeLessThan(due * 8)
  },
)

it('transactional messages behind 1500 marketing ones are claimed first, without reading those for every page', async () => {
  await env.DB.prepare(
    `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, created_at, updated_at, transactional)
     ${numbers} SELECT iif(i < ${due}, 'm_', 't_') || i, ?1, 'r_1', 'evt_' || i, 'u_' || i, 'c_1', 'scheduled', ${now - 1000} + (i >= ${due}), 0, 0, 0, i >= ${due} FROM n`,
  )
    .bind(setup.productId)
    .run()
  await tick(counting(), now)
  const ids = (setup.sends.take() as Array<{ id: string }>).map((m) => m.id)
  expect(ids).toHaveLength(1000)
  expect(ids.every((id) => id.startsWith('t_'))).toBe(true)
  // 11,506. Looking for them among all that is due: 28,006.
  expect(rowsRead.deliveries).toBeLessThan(due * 12)
})

it('people in flows: 1500 due at one moment are claimed once each, without sorting them all for every page', async () => {
  await env.DB.prepare(
    `INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry, step_id, due_at, status, created_at, updated_at)
     ${numbers} SELECT 'run_' || i, ?1, 'f_1', 'v_1', 'evt_' || i, 'u_' || i, 'every_time', 's_1', ${dueAt}, 'active', 0, 0 FROM n`,
  )
    .bind(setup.productId)
    .run()
  await claimAll()
  // A page looks again at the claimed runs before it: 21,004. Sorting all of them: 43,520.
  expect(rowsRead.flow_runs).toBeLessThan(due * 20)
})
