/**
 * `src/worker/pipeline/prune.ts` as it was on `main` before the flow tables
 * (ca6e902): what runs after a rollback. Only its imports are changed. Do not
 * update it.
 */
import { z } from 'zod'
import { readMeta } from '../../src/worker/db/meta'
import type { Bindings } from '../../src/worker/env'
import { limits, retention } from '../../src/worker/limits'
import { writeMeta } from '../../src/worker/pipeline/heartbeat'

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
  'rules',
  'channels',
  'write_keys',
  'agent_keys',
  'approvals',
  'changes',
] as const

/**
 * The tables of that list with no foreign key to `products`. A row can outlive
 * its product there: written just as the product went, or while a Worker ran
 * that did not know the table.
 */
const looseTables = [
  'agent_keys',
  'approvals',
  'changes',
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

/** Rows whose product is already gone. */
function ofMissingProducts(table: (typeof looseTables)[number]): string {
  return `SELECT t.rowid FROM ${table} t
    WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.id = t.product_id)`
}

/** A deleted product itself, once no table holds a row of it. */
const emptyDeletedProducts = `SELECT p.rowid FROM products p
  WHERE p.deleted_at IS NOT NULL ${productTables
    .map(
      (table) =>
        `AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.product_id = p.id)`,
    )
    .join(' ')}`

/** `?2` is the cutoff. An event stays while an unfinished delivery still needs it. */
const oldEvents = `SELECT e.rowid FROM products p CROSS JOIN events e ON e.product_id = p.id
  WHERE e.received_at < ?2 AND NOT EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.product_id = e.product_id AND d.event_id = e.event_id
      AND d.status IN ('scheduled', 'queued', 'sending')
  )`

/**
 * `?2` is the cutoff. Without `INDEXED BY`, SQLite picks the index on `status`
 * and reads every finished delivery for each batch.
 */
const oldDeliveries = `SELECT rowid FROM deliveries INDEXED BY deliveries_finished_updated
  WHERE status IN ('sent', 'skipped', 'failed') AND updated_at < ?2`

/** `?2` is the cutoff. The log of changes is kept as long as the messages. */
const oldChanges = 'SELECT rowid FROM changes WHERE created_at < ?2'

/** `?2` is the cutoff. Kept as long as the log. */
const oldApprovals = 'SELECT rowid FROM approvals WHERE created_at < ?2'

/** `?2` is now. */
const expiredSessions = 'SELECT rowid FROM sessions WHERE expires_at <= ?2'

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
  async function remove(table: PrunedTable, select: string, cutoff?: number) {
    while (removed[table] < rowsPerTable) {
      const size = Math.min(batchRows, rowsPerTable - removed[table])
      const { meta } = await env.DB.prepare(
        `DELETE FROM ${table} WHERE rowid IN (${select} LIMIT ?1)`,
      )
        .bind(...(cutoff === undefined ? [size] : [size, cutoff]))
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

  await remove('deliveries', oldDeliveries, now - deliveryDays * dayMs)
  await remove('changes', oldChanges, now - deliveryDays * dayMs)
  await remove('approvals', oldApprovals, now - deliveryDays * dayMs)
  await remove('events', oldEvents, now - eventDays * dayMs)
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
