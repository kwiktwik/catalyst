import type { Bindings } from '../env'
import { limits } from '../limits'
import { leaveLine } from './pace'

/**
 * A paused rule or flow (docs/RULES.md, "Pause"). Events still start it and
 * waits still run, but a message whose time comes is held: `dispatch` parks it
 * as `scheduled` without a `due_at`, so no claim takes it, `/health` does not
 * call it late, and a Worker that does not know the pause leaves it alone.
 * `paused_from` keeps when it was due. No check is made on the way in: each of
 * them, an unsubscribe or an exit event, is made when it goes on.
 */

/** The parked messages; exactly the condition of the index `deliveries_paused`. */
const parked = `d.paused_from IS NOT NULL AND d.status = 'scheduled'`

/**
 * The rule or flow a message is of, and the flow's old rule with it: that one
 * is retired, and what it still has waiting is paused with its flow.
 */
const ofSource = (id: string) =>
  `d.rule_id IN (
     SELECT ${id} UNION ALL
     SELECT s.id FROM flows f JOIN rules s ON s.id = f.source_rule_id AND s.retired_at IS NOT NULL
     WHERE f.id = ${id}
   )`

/**
 * Parks a claimed message; it was no attempt. When its rule or flow went on
 * meanwhile it is due again instead. `null` when it was stopped for good.
 */
export function park(
  env: Bindings,
  row: { id: string; flow_run_id: string | null },
  now: number,
): Promise<{ id: string } | null> {
  const paused = `EXISTS (
    SELECT 1 FROM ${row.flow_run_id === null ? 'rules' : 'flows'} s
    WHERE s.id = deliveries.rule_id AND s.paused_at IS NOT NULL
  )`
  return env.DB.prepare(
    `UPDATE deliveries SET status = 'scheduled', attempts = attempts - 1, lease_until = NULL,
       updated_at = ?2, ${leaveLine('?2')},
       paused_from = CASE WHEN ${paused} THEN due_at END,
       due_at = CASE WHEN ${paused} THEN NULL ELSE due_at END
     WHERE id = ?1 AND status = 'sending' AND stopped_as IS NULL
     RETURNING id`,
  )
    .bind(row.id, now)
    .first<{ id: string }>()
}

/**
 * Right after the pause of `id`, in its batch: what waits for the pace of its
 * channel waits for the pause now. It was not late, so it is due from now.
 */
export function leaveLinePaused(
  env: Bindings,
  id: string,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE deliveries AS d SET ${leaveLine('?2')}, paused_from = ?2, updated_at = ?2
     WHERE d.status = 'scheduled' AND d.paced_on IS NOT NULL AND ${ofSource('?1')}
       AND EXISTS (
         SELECT 1 FROM rules WHERE id = ?1 AND paused_at IS NOT NULL
         UNION ALL SELECT 1 FROM flows WHERE id = ?1 AND paused_at IS NOT NULL
       )`,
  ).bind(id, now)
}

/**
 * Right after `id` was resumed, in its batch: what is more than 24 hours late
 * ends, and the rest is due now. It keeps its time for the order in a line.
 */
export function letParkedGo(
  env: Bindings,
  id: string,
  now: number,
): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `UPDATE deliveries AS d SET status = 'skipped', reason = 'held_too_long', last_error = 'pause', updated_at = ?2
       WHERE ${parked} AND d.paused_from < ?3 AND ${ofSource('?1')}`,
    ).bind(id, now, now - limits.flowLateMs),
    env.DB.prepare(
      `UPDATE deliveries AS d SET due_at = ?2, paced_from = coalesce(d.paced_from, d.paused_from),
         paused_from = NULL, updated_at = ?2
       WHERE ${parked} AND ${ofSource('?1')}`,
    ).bind(id, now),
  ]
}

/** What a resume of `id` would send now, and what is too late for it. */
export async function countHeld(
  env: Bindings,
  id: string,
  now: number,
): Promise<{ messages: number; late: number }> {
  const row = await env.DB.prepare(
    `SELECT count(CASE WHEN d.paused_from >= ?2 THEN 1 END) AS messages,
       count(CASE WHEN d.paused_from < ?2 THEN 1 END) AS late
     FROM deliveries d WHERE ${parked} AND ${ofSource('?1')}`,
  )
    .bind(id, now - limits.flowLateMs)
    .first<{ messages: number; late: number }>()
  return row ?? { messages: 0, late: 0 }
}
