import { z } from 'zod'
import { readMeta } from '../db/meta'
import type { Bindings } from '../env'
import { limits, productRetention, retention } from '../limits'
import { writeMeta } from './heartbeat'

/**
 * The nightly cron (docs/RETENTION.md): removes what outlived its retention
 * and every row of deleted products, in batches, at most `rowsPerTable` rows
 * per table a run. What is left over goes the next night.
 */

/**
 * Every table that holds a product's rows, in the order they can go: rules
 * before the channels they reference, and `deliveries` before `events`. A new
 * table with a `product_id` belongs in this list.
 */
const productTables = [
  'deliveries',
  'events',
  'event_names',
  'profiles',
  'suppressions',
  'address_suppressions',
  'bounced_addresses',
  'provider_resumes',
  'user_merges',
  'message_event_urls',
  'message_events',
  'message_event_log',
  'message_caps',
  'channel_tries',
  'rules',
  'channels',
  'write_keys',
  'agent_keys',
  'product_moves',
  'approvals',
  'changes',
  'flow_run_steps',
  'flow_runs',
  'flow_holdouts',
  'flow_versions',
  'flows',
] as const

/**
 * The tables of that list with no foreign key to `products`. A row can outlive
 * its product there: written just as the product went, or while a Worker ran
 * that did not know the table. Each needs an index that starts with `product_id`.
 */
const looseTables = [
  'address_suppressions',
  'bounced_addresses',
  'provider_resumes',
  'user_merges',
  'message_event_urls',
  'message_events',
  'message_event_log',
  'message_caps',
  'channel_tries',
  'agent_keys',
  'product_moves',
  'approvals',
  'changes',
  'flow_run_steps',
  'flow_runs',
  'flow_holdouts',
  'flow_versions',
  'flows',
] as const satisfies readonly (typeof productTables)[number][]

const prunedTables = [...productTables, 'products', 'sessions'] as const

type PrunedTable = (typeof prunedTables)[number]

/** Rows removed, per table. */
export type PruneCounts = Record<PrunedTable, number>

export type PruneLimits = {
  /** Rows one `DELETE` removes. */
  batchRows: number
  /** Rows one run removes from one table. */
  rowsPerTable: number
}

const defaultLimits: PruneLimits = {
  batchRows: limits.pruneBatchRows,
  rowsPerTable: limits.pruneRowsPerTable,
}

export const pruneMeta = {
  lastRunAt: 'prune_last_run_at',
  lastCounts: 'prune_last_counts',
} as const

const dayMs = 24 * 60 * 60 * 1000

/**
 * Rows of deleted products. `CROSS JOIN` keeps `products` as the outer loop,
 * so each table is read through its index on `product_id`.
 */
function ofDeletedProducts(table: (typeof productTables)[number]): string {
  const rows = `SELECT t.rowid FROM products p CROSS JOIN ${table} t ON t.product_id = p.id
    WHERE p.deleted_at IS NOT NULL`
  if (table !== 'channels') return rows
  // A run that stopped at its cap may have left rules that still reference the channel.
  return `${rows} AND NOT EXISTS (
    SELECT 1 FROM rules r WHERE r.product_id = t.product_id AND r.channel_id = t.id
  )`
}

/**
 * Rows whose product is already gone. `ids` steps through the index from one
 * product id to the next, so the rows of the other products are not read: every
 * table of `looseTables` needs an index that starts with `product_id`.
 * `NOT MATERIALIZED` lets a batch stop at its last row; without it, each batch
 * lists every product id first.
 */
function ofMissingProducts(table: (typeof looseTables)[number]): string {
  return `WITH RECURSIVE ids(id) AS NOT MATERIALIZED (
      SELECT min(product_id) FROM ${table}
      UNION ALL
      SELECT (SELECT min(product_id) FROM ${table} WHERE product_id > ids.id)
      FROM ids WHERE ids.id IS NOT NULL
    )
    SELECT t.rowid FROM ids CROSS JOIN ${table} t ON t.product_id = ids.id
    WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.id = ids.id)`
}

/** A deleted product itself, once no table holds a row of it. */
const emptyDeletedProducts = `SELECT p.rowid FROM products p
  WHERE p.deleted_at IS NOT NULL ${productTables
    .map(
      (table) =>
        `AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.product_id = p.id)`,
    )
    .join(' ')}`

/** An event stays while an unfinished delivery or a person inside a flow still needs it. */
const notNeeded = `NOT EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.product_id = e.product_id AND d.event_id = e.event_id
      AND d.status IN ('scheduled', 'queued', 'sending')
  ) AND NOT EXISTS (
    SELECT 1 FROM flow_runs r
    WHERE r.product_id = e.product_id AND r.event_id = e.event_id AND r.status = 'active'
  )`

/** `?2` is the cutoff. */
const oldEvents = `SELECT e.rowid FROM products p CROSS JOIN events e ON e.product_id = p.id
  WHERE e.received_at < ?2 AND ${notNeeded}`

/**
 * `?2` is the cutoff. Without `INDEXED BY`, SQLite picks the index on `status`
 * and reads every finished delivery for each batch.
 */
const oldDeliveries = `SELECT rowid FROM deliveries INDEXED BY deliveries_finished_updated
  WHERE status IN ('sent', 'skipped', 'failed') AND updated_at < ?2`

/** `?2` is the cutoff. The log of changes is kept as long as the messages. */
const oldChanges = 'SELECT rowid FROM changes WHERE created_at < ?2'

/** `?2` is the cutoff. A provider tries an update again for days, not for a month. */
const oldResumes = 'SELECT rowid FROM provider_resumes WHERE at < ?2'

/** `?2` is the cutoff. A pace looks back 24 hours. */
const oldTries = 'SELECT rowid FROM channel_tries WHERE start < ?2'

/** `?2` is the cutoff. What a customer's server can no longer list. */
const oldMessageEvents =
  'SELECT rowid FROM message_event_log WHERE stored_at < ?2'

/** `?2` is the cutoff. Kept as long as the log. */
const oldApprovals = 'SELECT rowid FROM approvals WHERE created_at < ?2'

/** `?2` is the cutoff. Runs that are over, kept as long as their messages. */
const oldRuns = `SELECT r.rowid FROM flow_runs r INDEXED BY flow_runs_over_updated
  WHERE r.status IN ('finished', 'ended') AND r.updated_at < ?2`

/** `?2` is the cutoff. Kept as long as the runs they are compared with. */
const oldHoldouts = 'SELECT rowid FROM flow_holdouts WHERE created_at < ?2'

/**
 * The same rows of one product, `?3`, that keeps them for fewer days than the
 * deployment. Each goes through an index that starts with the product, or with
 * its flows, so the rows of the others are not read. A delivery is made before
 * it is finished, which is why its `created_at` may narrow the search.
 */
export const oldOfProduct = {
  events: `SELECT e.rowid FROM events e
    WHERE e.product_id = ?3 AND e.received_at < ?2 AND ${notNeeded}`,
  deliveries: `SELECT rowid FROM deliveries INDEXED BY deliveries_product_created
    WHERE product_id = ?3 AND created_at < ?2
      AND status IN ('sent', 'skipped', 'failed') AND updated_at < ?2`,
  runs: `SELECT r.rowid FROM flows f CROSS JOIN flow_runs r INDEXED BY flow_runs_flow_over ON r.flow_id = f.id
    WHERE f.product_id = ?3 AND r.status IN ('finished', 'ended') AND r.updated_at < ?2`,
  /** Those that go with their event, whose cutoff is `?4`. */
  runsOfEvents: `SELECT r.rowid FROM events e
    CROSS JOIN flow_runs r ON r.product_id = e.product_id AND r.event_id = e.event_id
    WHERE e.product_id = ?3 AND e.received_at < ?4 AND ${notNeeded}`,
  holdouts: `SELECT h.rowid FROM flows f CROSS JOIN flow_holdouts h ON h.flow_id = f.id
    WHERE f.product_id = ?3 AND h.created_at < ?2`,
} as const

const eventIsGone = `NOT EXISTS (
    SELECT 1 FROM events e WHERE e.product_id = r.product_id AND e.event_id = r.event_id
  )`

/** Runs whose trigger event is gone: nothing can go on or be explained without it. */
const runsWithoutEvent = `SELECT r.rowid FROM flow_runs r WHERE ${eventIsGone}`

/**
 * The steps of those runs. It reads the runs in one pass and stops when a batch
 * is full, while `stepsOf` finds every such run again for each batch.
 */
const stepsWithoutEvent = `SELECT s.rowid FROM flow_runs r CROSS JOIN flow_run_steps s ON s.run_id = r.id
  WHERE ${eventIsGone}`

/** The steps of the runs `runs` finds. Steps go first, and a run only once it has none. */
export const stepsOf = (runs: string) =>
  `SELECT s.rowid FROM flow_runs run CROSS JOIN flow_run_steps s ON s.run_id = run.id
   WHERE run.rowid IN (${runs})`

const withoutSteps = (runs: string) =>
  `${runs} AND NOT EXISTS (SELECT 1 FROM flow_run_steps s WHERE s.run_id = r.id)`

/** `?2` is now. Nobody can accept these any more. */
const expiredMoves = 'SELECT rowid FROM product_moves WHERE expires_at <= ?2'

/** `?2` is now. */
const expiredSessions = 'SELECT rowid FROM sessions WHERE expires_at <= ?2'

async function productsThatKeepLess(env: Bindings) {
  const { results } = await env.DB.prepare(
    `SELECT id, event_days AS eventDays, message_days AS messageDays FROM products
     WHERE deleted_at IS NULL AND (event_days IS NOT NULL OR message_days IS NOT NULL)`,
  ).all<{ id: string; eventDays: number | null; messageDays: number | null }>()
  return results
}

/** Removes everything past its retention and the rows of deleted products. `now` is UTC milliseconds from the caller. */
export async function prune(
  env: Bindings,
  now: number,
  { batchRows, rowsPerTable }: PruneLimits = defaultLimits,
): Promise<PruneCounts> {
  const { eventDays, deliveryDays } = retention(env)
  const removed = Object.fromEntries(
    prunedTables.map((table) => [table, 0]),
  ) as PruneCounts

  /** Deletes the rows `select` finds, a batch at a time, until none is left or the table's cap is reached. */
  async function remove(
    table: PrunedTable,
    select: string,
    cutoff?: number,
    productId?: string,
  ) {
    while (removed[table] < rowsPerTable) {
      const size = Math.min(batchRows, rowsPerTable - removed[table])
      const { meta } = await env.DB.prepare(
        `DELETE FROM ${table} WHERE rowid IN (${select} LIMIT ?1)`,
      )
        .bind(
          size,
          ...(cutoff === undefined ? [] : [cutoff]),
          ...(productId === undefined ? [] : [productId]),
        )
        .run()
      removed[table] += meta.changes
      if (meta.changes < size) return
    }
  }

  // Deleted products first: a person asked for that, and it comes to an end,
  // while old rows arrive every day.
  for (const table of productTables) {
    await remove(table, ofDeletedProducts(table))
  }
  await remove('products', emptyDeletedProducts)
  for (const table of looseTables) {
    await remove(table, ofMissingProducts(table))
  }

  // Products that keep less, before what is old for everybody: a person was told
  // how many rows go tonight, and the caps are shared. The log of changes and the
  // approvals are not in it: they say what people did here, also that somebody
  // set this.
  for (const { id, ...own } of await productsThatKeepLess(env)) {
    const days = productRetention(env, own)
    const events = now - days.eventDays * dayMs
    const messages = now - days.deliveryDays * dayMs
    await remove('deliveries', oldOfProduct.deliveries, messages, id)
    await remove('events', oldOfProduct.events, events, id)
    await remove('flow_run_steps', stepsOf(oldOfProduct.runs), messages, id)
    await remove('flow_runs', withoutSteps(oldOfProduct.runs), messages, id)
    await remove('flow_holdouts', oldOfProduct.holdouts, messages, id)
  }

  await remove('deliveries', oldDeliveries, now - deliveryDays * dayMs)
  await remove('changes', oldChanges, now - deliveryDays * dayMs)
  await remove('approvals', oldApprovals, now - deliveryDays * dayMs)
  await remove('provider_resumes', oldResumes, now - deliveryDays * dayMs)
  await remove('channel_tries', oldTries, now - 2 * dayMs)
  await remove(
    'message_event_log',
    oldMessageEvents,
    now - limits.messageEvents.keptDays * dayMs,
  )
  await remove('events', oldEvents, now - eventDays * dayMs)
  await remove('flow_run_steps', stepsOf(oldRuns), now - deliveryDays * dayMs)
  await remove('flow_runs', withoutSteps(oldRuns), now - deliveryDays * dayMs)
  await remove('flow_holdouts', oldHoldouts, now - deliveryDays * dayMs)
  await remove('flow_run_steps', stepsWithoutEvent)
  await remove('flow_runs', withoutSteps(runsWithoutEvent))
  await remove('product_moves', expiredMoves, now)
  await remove('sessions', expiredSessions, now)

  await writeMeta(env, pruneMeta.lastCounts, now, JSON.stringify(removed))
  await writeMeta(env, pruneMeta.lastRunAt, now)
  return removed
}

const storedCounts = z.partialRecord(z.enum(prunedTables), z.number())

/** The last finished run, or `null` before the first. */
export async function readLastPrune(env: Bindings): Promise<{
  ranAt: number
  removed: Partial<PruneCounts>
} | null> {
  const meta = await readMeta(env)
  const ranAt = Number(meta.get(pruneMeta.lastRunAt) ?? Number.NaN)
  if (!Number.isFinite(ranAt)) return null
  const counts = storedCounts.safeParse(
    JSON.parse(meta.get(pruneMeta.lastCounts) ?? '{}'),
  )
  return { ranAt, removed: counts.success ? counts.data : {} }
}
