import type { Bindings } from '../env'
import { limits } from '../limits'
import { previewOn } from '../preview'

/** What the list of flows and rules says about each: who is inside now, and what went out. */

export type SourceCounts = {
  /** In a flow: the people inside, on any version. Of a rule: those whose message still has to go out. */
  people_inside: number
  sent_7_days: number
}

/** A message that used all its retries ends this long after its first try. */
const retriesMs = limits.retryDelaysMs.reduce((sum, delay) => sum + delay, 0)

/** By the id of a rule or flow. One without anything to count is left out. */
export async function sourceCounts(
  env: Bindings,
  productId: string,
  now: number,
): Promise<Record<string, SourceCounts>> {
  type Row = { id: string; n: number }
  const [sent, waiting, inside] = await env.DB.batch<Row>([
    // By channel: that is what the index of the sent ones needs.
    env.DB.prepare(
      `SELECT rule_id AS id, count(*) AS n FROM deliveries
       WHERE product_id = ?1 AND channel_id IN (SELECT id FROM channels WHERE product_id = ?1)
         AND sent_at >= ?2 AND status = 'sent'
       GROUP BY rule_id`,
    ).bind(productId, now - limits.totalsMs),
    // The bound on created_at is the oldest one that can still be waiting.
    env.DB.prepare(
      `SELECT rule_id AS id, count(DISTINCT user_id) AS n FROM deliveries
       WHERE product_id = ?1 AND flow_run_id IS NULL
         AND created_at >= ?2 - 1000 * (
           SELECT coalesce(max(wait_seconds), 0) FROM rules WHERE product_id = ?1
         )
         AND status IN ('scheduled', 'queued', 'sending')
       GROUP BY rule_id`,
    ).bind(productId, now - limits.attention.windowMs - retriesMs),
    env.DB.prepare(
      `SELECT f.id, (
         SELECT count(*) FROM flow_runs r WHERE r.flow_id = f.id AND r.status = 'active'
       ) AS n
       FROM flows f WHERE f.product_id = ?1 AND f.deleted_at IS NULL AND ?2`,
    ).bind(productId, previewOn(env, 'flows') ? 1 : 0),
  ])
  const counts: Record<string, SourceCounts> = {}
  const add = (rows: Row[] | undefined, field: keyof SourceCounts) => {
    for (const { id, n } of rows ?? []) {
      if (n === 0) continue
      counts[id] ??= { people_inside: 0, sent_7_days: 0 }
      counts[id][field] = n
    }
  }
  add(sent?.results, 'sent_7_days')
  add(waiting?.results, 'people_inside')
  add(inside?.results, 'people_inside')
  return counts
}
