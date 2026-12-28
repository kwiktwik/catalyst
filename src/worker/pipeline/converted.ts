import type { Bindings } from '../env'
import type { ReasonCode } from '../explain'

/**
 * A rule that a flow took over (docs/FLOWS.md, "A rule becomes a flow"). The
 * rule is retired: it starts nothing new, and what it still had waiting goes
 * out while `rules.enabled` is true.
 *
 * One key keeps an event from sending twice: the id a rule's message has for
 * that event. A flow that replaced the rule starts a run only when no message
 * has it, and stores a row with it that is never sent. So whichever of the two
 * was first keeps the other out, also in a Worker that does not know
 * `retired_at` and starts the rule again.
 */

/** `deliveries.reason` of that row. It is no message, and no screen or tool shows it. */
export const convertedReason = 'converted_to_flow'

/** Every read of messages for a person or an agent asks for this. */
export const isMessage = `reason IS NOT '${convertedReason}'`

/** A rule's messages that are not over; exactly the condition of the index `deliveries_rule_waiting`. */
export const ruleWaiting = `d.flow_run_id IS NULL AND d.status IN ('scheduled', 'queued', 'sending')`

/**
 * The live version of the flow `f`. A flow that replaced a rule keeps it in a
 * column of its own (`schema.ts`). Both are set only when an older Worker
 * published it since: that is then the later one.
 */
export const liveVersionOf =
  'coalesce(f.live_version_id, f.converted_version_id)'

/**
 * Ends what the rule behind a flow still had waiting. `only` says when, with
 * `s` as the rule, `f` as the flow and `values` from `?4` on.
 */
export function skipRuleMessages(
  env: Bindings,
  flowId: string,
  reason: ReasonCode,
  only: string,
  now: number,
  ...values: string[]
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE deliveries AS d SET status = 'skipped', reason = ?2, last_error = NULL,
       lease_until = NULL, updated_at = ?3
     WHERE ${ruleWaiting} AND d.status <> 'sending' AND d.rule_id = (
       SELECT s.id FROM flows f JOIN rules s ON s.id = f.source_rule_id
       WHERE f.id = ?1 AND ${only}
     )`,
  ).bind(flowId, reason, now, ...values)
}

/**
 * Turns the retired rule off with its flow, so that a Worker that does not know
 * `retired_at` cannot bring back what a person stopped. With `deleted` it goes
 * with its flow.
 */
export function stopRule(
  env: Bindings,
  flowId: string,
  now: number,
  { deleted }: { deleted: boolean },
): D1PreparedStatement[] {
  // Only after the write that did it: a delete may have been refused.
  const over = deleted ? 'f.deleted_at IS NOT NULL' : "f.status <> 'on'"
  return [
    env.DB.prepare(
      `UPDATE rules SET enabled = 0, paused_at = NULL, updated_at = ?2, revision = revision + 1,
         deleted_at = (SELECT f.deleted_at FROM flows f WHERE f.id = ?1)
       WHERE retired_at IS NOT NULL AND deleted_at IS NULL AND (enabled = 1 OR ?3)
         AND id = (SELECT f.source_rule_id FROM flows f WHERE f.id = ?1 AND ${over})`,
    ).bind(flowId, now, deleted ? 1 : 0),
    skipRuleMessages(
      env,
      flowId,
      'flow_off',
      `s.retired_at IS NOT NULL AND s.enabled = 0 AND ${over}`,
      now,
    ),
  ]
}

/** The rule behind a flow is paused with it, as long as it still has something to send. */
export function pauseRetired(
  env: Bindings,
  flowId: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE rules SET paused_at = (SELECT f.paused_at FROM flows f WHERE f.id = ?1)
     WHERE retired_at IS NOT NULL AND deleted_at IS NULL
       AND id = (SELECT f.source_rule_id FROM flows f WHERE f.id = ?1)`,
  ).bind(flowId)
}

/**
 * The rule goes over to the flow, in the batch that made `versionId` its live
 * version. What the rule had waiting while a person had it off is over, not
 * brought back; the rest still goes out. `stopOld` ends that as well when the
 * flow had replaced the rule before: it is then an old version of the flow.
 */
export function retireRule(
  env: Bindings,
  flowId: string,
  versionId: string,
  now: number,
  { stopOld }: { stopOld: boolean },
): D1PreparedStatement[] {
  return [
    skipRuleMessages(
      env,
      flowId,
      'rule_off',
      'f.converted_version_id = ?4 AND s.enabled = 0',
      now,
      versionId,
    ),
    ...(stopOld
      ? [
          skipRuleMessages(
            env,
            flowId,
            'version_stopped',
            'f.converted_version_id = ?4 AND s.retired_at IS NOT NULL',
            now,
            versionId,
          ),
        ]
      : []),
    env.DB.prepare(
      `UPDATE rules SET enabled = 1, retired_at = coalesce(retired_at, ?2),
         updated_at = ?2, revision = revision + 1
       WHERE deleted_at IS NULL AND id = (
         SELECT f.source_rule_id FROM flows f WHERE f.id = ?1 AND f.converted_version_id = ?3
       )`,
    ).bind(flowId, now, versionId),
    // A pause of the rule goes over as well: nothing goes out that was held.
    env.DB.prepare(
      `UPDATE flows SET paused_at = (SELECT s.paused_at FROM rules s WHERE s.id = flows.source_rule_id AND s.deleted_at IS NULL)
       WHERE id = ?1 AND converted_version_id = ?2 AND paused_at IS NULL`,
    ).bind(flowId, versionId),
    pauseRetired(env, flowId),
  ]
}
