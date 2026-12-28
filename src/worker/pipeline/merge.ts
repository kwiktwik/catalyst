import { z } from 'zod'
import type { Bindings } from '../env'
import { limits } from '../limits'

/**
 * The long part of a merge (docs/MERGE.md): the rows that still have the old id
 * get the one the person has now, a page at a time. `mergePeople` did the rest
 * in one batch, so nothing here changes what anybody gets: until it is done the
 * pipeline reads both ids (`idsOfPerson`).
 *
 * Every page is one statement that finds its own rows, so it may stop anywhere,
 * run twice, or run beside another one.
 */

/** What `mergePeople` and the cron put on `catalyst-events`. */
export const mergeMessage = z.object({
  type: z.literal('merge'),
  id: z.string().min(1),
})

export type MergeMessage = z.infer<typeof mergeMessage>

/** The tables with rows by user id that a merge moves, what else changes on a row included. Each has an index on product and user. */
const moved = {
  deliveries: ', merged = 1',
  events: '',
  flow_runs: '',
  flow_run_steps: '',
  flow_holdouts: '',
} as const

const tables = Object.keys(moved) as (keyof typeof moved)[]

/** Moves at most `pages` pages. Whether the merge is finished now. */
export async function moveRows(
  env: Bindings,
  id: string,
  pages: number,
  now: number,
): Promise<boolean> {
  const { pageRows } = limits.merge
  let left = pages
  for (const table of tables) {
    for (;;) {
      if (left === 0) return false
      left--
      // The id they move to is read here: it may be another one by now.
      const { meta } = await env.DB.prepare(
        `UPDATE ${table} SET user_id = (SELECT m.into_user_id FROM user_merges m WHERE m.id = ?1)${moved[table]}
         WHERE rowid IN (
           SELECT t.rowid FROM user_merges m CROSS JOIN ${table} t ON t.product_id = m.product_id AND t.user_id = m.user_id
           WHERE m.id = ?1 LIMIT ?2)`,
      )
        .bind(id, pageRows)
        .run()
      if (meta.changes < pageRows) break
    }
  }
  const { meta } = await env.DB.prepare(
    `UPDATE user_merges AS m SET finished_at = ?2, lease_until = NULL
     WHERE m.id = ?1 AND ${tables
       .map(
         (table) =>
           `NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.product_id = m.product_id AND t.user_id = m.user_id)`,
       )
       .join(' AND ')}`,
  )
    .bind(id, now)
    .run()
  return meta.changes > 0
}

export async function publishMerges(
  env: Bindings,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  await env.EVENTS.sendBatch(
    ids.map((id) => ({
      body: { type: 'merge', id } satisfies MergeMessage,
      contentType: 'json' as const,
    })),
  )
}

/** The events consumer for one `merge` message: moves some pages, and sends the next message when there is more. */
export async function continueMerge(
  env: Bindings,
  id: string,
  now: number,
): Promise<void> {
  // The cron leaves it alone meanwhile.
  const row = await env.DB.prepare(
    `UPDATE user_merges SET lease_until = ?2 WHERE id = ?1 AND finished_at IS NULL RETURNING id`,
  )
    .bind(id, now + limits.merge.leaseMs)
    .first()
  if (!row) return
  if (await moveRows(env, id, limits.merge.pagesPerMessage, now)) return
  await publishMerges(env, [id])
}

/** The cron's part: a merge whose message was lost, or whose call died, goes on. Returns how many. */
export async function tickMerges(env: Bindings, now: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `UPDATE user_merges SET lease_until = ?2 WHERE id IN (
       SELECT id FROM user_merges WHERE finished_at IS NULL AND lease_until <= ?1
       ORDER BY lease_until LIMIT ?3)
     RETURNING id`,
  )
    .bind(now, now + limits.merge.leaseMs, limits.merge.perTick)
    .all<{ id: string }>()
  await publishMerges(
    env,
    results.map((row) => row.id),
  )
  return results.length
}
