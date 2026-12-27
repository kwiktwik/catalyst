import type { Bindings } from '../env'

/**
 * "Not now for this person": the provider refuses a message today that it may
 * take tomorrow. The message goes back to `scheduled` on the slow ladder of its
 * rule or step (`deliveries.retry_hours`, stored when it was sent), and
 * `dispatch` makes every check again before the next try. The provider may say
 * it at once or in a later receipt, so this one statement is for both.
 */

const hourMs = 60 * 60 * 1000

/**
 * When the next try is due, or `NULL` when none is left. The hours count from
 * the first try, and one that has passed is not made up for. A flow that was
 * turned off or deleted meanwhile starts no new try. `?3` is now.
 */
const nextTry = `(SELECT min(deliveries.first_tried_at + h.value * ${hourMs}) FROM json_each(deliveries.retry_hours) h
  WHERE deliveries.first_tried_at + h.value * ${hourMs} > ?3
    AND (deliveries.flow_run_id IS NULL OR EXISTS (
      SELECT 1 FROM flows f WHERE f.id = deliveries.rule_id
        AND f.status IN ('on', 'finishing') AND f.deleted_at IS NULL)))`

/**
 * Back to `scheduled` for the next slow try, or `failed` with the provider's
 * words when there is none. `where` picks the row, its values are `?4` on. The
 * quick ladder for outages starts over with each slow try.
 */
export function notNow(
  env: Bindings,
  { reason, detail }: { reason: string; detail: string | null },
  now: number,
  where: string,
  ...values: string[]
): D1PreparedStatement {
  const over = `${nextTry} IS NULL`
  return env.DB.prepare(
    `UPDATE deliveries SET
       status = CASE WHEN ${over} THEN 'failed' ELSE 'scheduled' END,
       reason = CASE WHEN ${over} THEN ?1 END,
       last_error = CASE WHEN ${over} THEN ?2 ELSE ?1 END,
       due_at = CASE WHEN ${over} THEN due_at ELSE ${nextTry} END,
       attempts = CASE WHEN ${over} THEN attempts ELSE 0 END,
       not_now = CASE WHEN ${over} THEN not_now ELSE not_now + 1 END,
       sent_at = CASE WHEN ${over} THEN sent_at END,
       lease_until = NULL, updated_at = ?3
     WHERE ${where}`,
  ).bind(reason, detail, now, ...values)
}
