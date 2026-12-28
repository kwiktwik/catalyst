import { z } from 'zod'
import type { Bindings } from '../env'
import type { ReasonCode } from '../explain'
import type { Flow } from '../flows/definition'
import { keyValueSql } from '../flows/key'
import {
  askedIn,
  type MessageState,
  stepsAfter,
  transactionalNext,
  walk,
} from '../flows/walk'
import { limits } from '../limits'
import { currentId, idsOfPerson } from '../merges'
import { previewOn } from '../preview'
import { reachOn } from '../reach'
import { ruleWaiting } from './converted'
import { type DeliveryMessage, deliveryId } from './deliveries'

/**
 * People inside flows (docs/FLOWS.md, "Running"). A run is `active` until it
 * comes to its end (`finished`) or is cut short (`ended`, with a reason).
 *
 * An active run waits (`due_at`, no lease) or has a `run` message on its way
 * (a lease). `advanceRun` works in memory and stores everything in one batch
 * that applies only while the run still stands where it was read, so a message
 * that comes twice, or two at once, moves the run once.
 */

/** Why a run was cut short. Its messages that have not gone out are skipped with the same reason. */
export type RunEnd =
  | Extract<
      ReasonCode,
      | 'exit_event_happened'
      | 'flow_off'
      | 'held_too_long'
      | 'merged'
      | 'removed_from_flow'
      | 'version_stopped'
    >
  /** Its trigger event or its version is no longer stored. */
  | 'event_gone'

/** What the events consumer and the cron put on `catalyst-events`. */
export const runMessage = z.object({
  type: z.literal('run'),
  id: z.string().min(1),
})

export type RunMessage = z.infer<typeof runMessage>

export async function publishRuns(env: Bindings, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await env.EVENTS.sendBatch(
    ids.map((id) => ({
      body: { type: 'run', id } satisfies RunMessage,
      contentType: 'json' as const,
    })),
  )
}

export async function publishDeliveries(
  env: Bindings,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  await env.SENDS.sendBatch(
    ids.map((id) => ({
      body: { type: 'delivery', id } satisfies DeliveryMessage,
      contentType: 'json' as const,
    })),
  )
}

/**
 * Which of `names` the person did after `occurredAt`, when they entered. An
 * older event that arrives late is not one. In a flow with a key only events
 * with the value of the event that started the run are.
 */
export async function eventsSince(
  env: Bindings,
  productId: string,
  userId: string,
  names: string[],
  occurredAt: number,
  same: { key: string | undefined; eventId: string },
): Promise<Set<string>> {
  if (names.length === 0) return new Set()
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT name FROM events
     WHERE product_id = ?1 AND user_id IN ${idsOfPerson('?1', '?2')}
       AND name IN (SELECT value FROM json_each(?3)) AND occurred_at > ?4
       ${
         same.key === undefined
           ? ''
           : `AND ${keyValueSql('events.properties', '?5')} = (
         SELECT ${keyValueSql('t.properties', '?5')} FROM events t
         WHERE t.product_id = ?1 AND t.event_id = ?6)`
       }`,
  )
    .bind(
      productId,
      userId,
      JSON.stringify(names),
      occurredAt,
      ...(same.key === undefined ? [] : [same.key, same.eventId]),
    )
    .all<{ name: string }>()
  return new Set(results.map((row) => row.name))
}

/** The message `d` has gone out, or may have: it is being sent, or a try got no answer. */
const mayHaveGone = `(d.status IN ('sent', 'sending') OR d.may_be_sent = 1)`

/** How far the messages of these steps have got in one run. A step without a message is left out. */
async function messageStates(
  env: Bindings,
  runId: string,
  stepIds: string[],
): Promise<Map<string, MessageState>> {
  if (stepIds.length === 0) return new Map()
  const stepOf = new Map(
    await Promise.all(
      stepIds.map(async (id) => [await deliveryId(runId, id), id] as const),
    ),
  )
  const { results } = await env.DB.prepare(
    `SELECT d.id, CASE WHEN d.read_at IS NOT NULL THEN 'read'
       WHEN d.delivered_at IS NOT NULL THEN 'delivered'
       WHEN ${mayHaveGone} THEN 'sent' ELSE 'not_sent' END AS state
     FROM deliveries d WHERE d.id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify([...stepOf.keys()]))
    .all<{ id: string; state: MessageState }>()
  return new Map(
    results.map((row) => [stepOf.get(row.id) as string, row.state]),
  )
}

export function isLate(dueAt: number, now: number): boolean {
  return now - dueAt > limits.flowLateMs
}

type ClaimedRun = {
  id: string
  product_id: string
  flow_id: string
  version_id: string
  event_id: string
  user_id: string
  step_id: string | null
  due_at: number
}

type RunSource = {
  definition: string
  product_deleted_at: number | null
  occurred_at: number
  received_at: number
  properties: string
  traits: string | null
}

/** The run still stands where it was claimed. `?1` is its id and `?2` its step. */
const stillThere = `r.id = ?1 AND r.step_id IS ?2 AND r.status = 'active' AND r.lease_until IS NOT NULL`

async function endRun(
  env: Bindings,
  run: ClaimedRun,
  reason: RunEnd,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE flow_runs AS r SET status = 'ended', exit_reason = ?3, step_id = NULL,
       due_at = NULL, lease_until = NULL, updated_at = ?4
     WHERE ${stillThere}`,
  )
    .bind(run.id, run.step_id, reason, now)
    .run()
}

/** The messages an earlier copy of this `run` message stored and died before publishing. */
async function publishStored(env: Bindings, runId: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT d.id FROM flow_runs r
     JOIN deliveries d ON d.rule_id = r.flow_id AND d.status = 'queued' AND d.flow_run_id = r.id
     WHERE r.id = ?1`,
  )
    .bind(runId)
    .all<{ id: string }>()
  await publishDeliveries(
    env,
    results.map((row) => row.id),
  )
}

/** The events consumer for one `run` message: takes the person on to their next wait, or to the end. */
export async function advanceRun(
  env: Bindings,
  id: string,
  now: number,
  tries = 1,
): Promise<void> {
  // Not exclusive: a redelivery must get through right after a crash, and of
  // two copies at once only one can store its result.
  const run = await env.DB.prepare(
    `UPDATE flow_runs SET lease_until = ?2
     WHERE id = ?1 AND status = 'active' AND lease_until IS NOT NULL AND due_at <= ?3
     RETURNING id, product_id, flow_id, version_id, event_id, user_id, step_id, due_at`,
  )
    .bind(id, now + limits.leaseQueuedMs, now)
    .first<ClaimedRun>()
  if (!run) return publishStored(env, id)
  if (isLate(run.due_at, now)) return endRun(env, run, 'held_too_long', now)

  // The version the person entered, whatever was published since.
  const source = await env.DB.prepare(
    `SELECT v.definition, p.deleted_at AS product_deleted_at,
       e.occurred_at, e.received_at, e.properties, u.traits
     FROM flow_versions v
     JOIN products p ON p.id = v.product_id
     JOIN events e ON e.product_id = v.product_id AND e.event_id = ?2
     LEFT JOIN profiles u ON u.product_id = v.product_id AND u.user_id = ${currentId('v.product_id', '?3')}
     WHERE v.id = ?1`,
  )
    .bind(run.version_id, run.event_id, run.user_id)
    .first<RunSource>()
  if (!source) return endRun(env, run, 'event_gone', now)
  if (source.product_deleted_at !== null) {
    return endRun(env, run, 'flow_off', now)
  }
  const flow = JSON.parse(source.definition) as Flow
  const steps =
    run.step_id === null
      ? flow.steps
      : // Only the `run` message of the wait's end gets here: that step is over.
        (stepsAfter(flow.steps, run.step_id) ?? [])

  const asked = askedIn(steps)
  const happened = await eventsSince(
    env,
    run.product_id,
    run.user_id,
    [...flow.exit_events, ...asked.events],
    source.occurred_at,
    { key: flow.key, eventId: run.event_id },
  )
  if (flow.exit_events.some((name) => happened.has(name))) {
    return endRun(env, run, 'exit_event_happened', now)
  }

  const traits = JSON.parse(source.traits ?? '{}') as Record<string, unknown>
  const [states, ...reached] = await Promise.all([
    messageStates(env, run.id, asked.messages),
    ...asked.mediums.map((medium) =>
      reachOn(
        env,
        { productId: run.product_id, userId: run.user_id },
        traits,
        medium,
      ),
    ),
  ])
  const walked = walk(steps, {
    // Like a rule's wait, the first one counts from when the event was received.
    from: run.step_id === null ? source.received_at : run.due_at,
    now,
    input: {
      properties: JSON.parse(source.properties) as Record<string, unknown>,
      traits,
    },
    happened,
    messages: states,
    reach: new Map(
      asked.mediums.flatMap((medium, index) => {
        const one = reached[index]
        return one ? [[medium, one] as const] : []
      }),
    ),
  })
  const passed =
    run.step_id === null
      ? walked.passed
      : [{ step_id: run.step_id, result: 'done' }, ...walked.passed]
  const messages = await Promise.all(
    walked.messages.map(async (step) => ({
      id: await deliveryId(run.id, step.id),
      step_id: step.id,
      channel_id: step.channel_id,
      transactional: step.transactional ? 1 : 0,
    })),
  )
  const replaced = await Promise.all(
    [...new Set(walked.replaced)].map((stepId) => deliveryId(run.id, stepId)),
  )
  // A message that was found not sent may be on its way by now. Then nothing of
  // this applies, and the run looks again: at most one of the two goes out.
  const stillUnsent = (ids: string) => `NOT EXISTS (
    SELECT 1 FROM json_each(${ids}) q JOIN deliveries d ON d.id = q.value WHERE ${mayHaveGone})`
  const unsent = JSON.stringify(replaced)

  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO flow_run_steps (run_id, step_id, product_id, user_id, result, created_at, found)
       SELECT r.id, s.value->>'step_id', r.product_id, r.user_id, s.value->>'result', ?4, s.value->'found'
       FROM flow_runs r, json_each(?3) s
       WHERE ${stillThere} AND ${stillUnsent('?5')}
       ON CONFLICT (run_id, step_id) DO NOTHING`,
    ).bind(run.id, run.step_id, JSON.stringify(passed), now, unsent),
    env.DB.prepare(
      `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at,
         attempts, lease_until, created_at, updated_at, flow_run_id, flow_step_id, transactional)
       SELECT m.value->>'id', r.product_id, r.flow_id, r.event_id, r.user_id, m.value->>'channel_id',
         'queued', ?4, 0, ?5, ?4, ?4, r.id, m.value->>'step_id', m.value->>'transactional'
       FROM flow_runs r, json_each(?3) m
       WHERE ${stillThere} AND ${stillUnsent('?6')}
       ON CONFLICT (id) DO NOTHING`,
    ).bind(
      run.id,
      run.step_id,
      JSON.stringify(messages),
      now,
      now + limits.leaseQueuedMs,
      unsent,
    ),
    // Also one of this very move: with no wait in between it has not gone out.
    ...(replaced.length === 0
      ? []
      : [
          env.DB.prepare(
            `UPDATE deliveries SET status = 'skipped', reason = 'replaced', last_error = NULL,
               lease_until = NULL, updated_at = ?3
             WHERE id IN (SELECT value FROM json_each(?4)) AND status IN ('scheduled', 'queued')
               AND ${stillUnsent('?4')}
               AND EXISTS (SELECT 1 FROM flow_runs r WHERE ${stillThere})`,
          ).bind(run.id, run.step_id, now, unsent),
        ]),
    // Last: from here on the run no longer stands where it was.
    env.DB.prepare(
      `UPDATE flow_runs AS r SET status = ?3, step_id = ?4, due_at = ?5, lease_until = NULL, updated_at = ?6,
         transactional = ?7
       WHERE ${stillThere} AND ${stillUnsent('?8')}`,
    ).bind(
      run.id,
      run.step_id,
      walked.waiting ? 'active' : 'finished',
      walked.waiting?.step_id ?? null,
      walked.waiting?.due_at ?? null,
      now,
      transactionalNext(
        stepsAfter(flow.steps, walked.waiting?.step_id ?? '') ?? [],
      )
        ? 1
        : 0,
      unsent,
    ),
  ])
  if (results.at(-1)?.meta.changes === 0) {
    // Another copy was faster, or the run ended meanwhile.
    if (replaced.length === 0) return
    // Or a message went out meanwhile. A run that has moved on is not claimed again.
    if (tries < 3) return advanceRun(env, id, now, tries + 1)
    throw new Error('A message the flow asks about kept changing.')
  }
  await publishDeliveries(
    env,
    messages
      .filter((message) => !replaced.includes(message.id))
      .map((message) => message.id),
  )
}

/**
 * Sends a `run` message for every due run, oldest first, those that come to a
 * transactional message before the others (`claimDue`), also for one whose
 * lease ran out because its message was lost. As with deliveries, only rows
 * this update changed are published, so two ticks never publish the same one.
 * Runs due at the same moment go in any order: to sort them would read them all.
 */
export async function claimDueRuns(
  env: Bindings,
  now: number,
): Promise<number> {
  let published = 0
  let transactional = true
  while (published < limits.dueRowsPerTick) {
    const size = Math.min(
      limits.dueRowsPerPage,
      limits.dueRowsPerTick - published,
    )
    const { results } = await env.DB.prepare(
      `UPDATE flow_runs SET lease_until = ?2
       WHERE id IN (
         SELECT id FROM flow_runs
         WHERE status = 'active' AND due_at <= ?1 AND (lease_until IS NULL OR lease_until < ?1)
           ${transactional ? 'AND transactional = 1' : ''}
         ORDER BY due_at
         LIMIT ?3
       )
       RETURNING id`,
    )
      .bind(now, now + limits.leaseQueuedMs, size)
      .all<{ id: string }>()
    await publishRuns(
      env,
      results.map((row) => row.id),
    )
    published += results.length
    if (results.length === size) continue
    if (!transactional) break
    transactional = false
  }
  return published
}

/**
 * Turns `finishing` flows `off` once nobody is inside and none of their
 * messages is on its way, those of a rule it took over from included. One flow,
 * or with `null` every one. What an ended run still had waiting is skipped
 * first, so a retry due in hours does not hold its flow up. The rule behind a
 * flow that is off is turned off as well (`converted.ts`).
 */
export function settleFinishing(
  env: Bindings,
  flowId: string | null,
  now: number,
): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `UPDATE deliveries SET status = 'skipped', last_error = NULL, lease_until = NULL, updated_at = ?2,
         reason = (SELECT r.exit_reason FROM flow_runs r WHERE r.id = deliveries.flow_run_id)
       WHERE flow_run_id IS NOT NULL AND status IN ('scheduled', 'queued')
         AND rule_id IN (SELECT id FROM flows WHERE id = ?1 OR (?1 IS NULL AND status = 'finishing'))
         AND EXISTS (SELECT 1 FROM flow_runs r WHERE r.id = deliveries.flow_run_id AND r.status = 'ended')`,
    ).bind(flowId, now),
    env.DB.prepare(
      `UPDATE flows SET status = 'off', paused_at = NULL
       WHERE status = 'finishing' AND (?1 IS NULL OR id = ?1)
         AND NOT EXISTS (
           SELECT 1 FROM flow_runs r WHERE r.flow_id = flows.id AND r.status = 'active'
         )
         AND NOT EXISTS (
           SELECT 1 FROM deliveries d
           WHERE d.rule_id = flows.id AND d.flow_run_id IS NOT NULL
             AND d.status IN ('scheduled', 'queued', 'sending')
         )
         AND NOT EXISTS (
           SELECT 1 FROM rules s JOIN deliveries d ON d.rule_id = s.id
           WHERE s.id = flows.source_rule_id AND s.retired_at IS NOT NULL
             AND s.enabled = 1 AND s.deleted_at IS NULL AND ${ruleWaiting}
         )`,
    ).bind(flowId),
    env.DB.prepare(
      `UPDATE rules SET enabled = 0, paused_at = NULL, updated_at = ?2, revision = revision + 1
       WHERE enabled = 1 AND retired_at IS NOT NULL
         AND id IN (
           SELECT f.source_rule_id FROM flows f
           WHERE f.source_rule_id IS NOT NULL AND f.deleted_at IS NULL
             AND f.status = 'off' AND (?1 IS NULL OR f.id = ?1)
         )
         AND NOT EXISTS (
           SELECT 1 FROM deliveries d WHERE d.rule_id = rules.id AND ${ruleWaiting}
         )`,
    ).bind(flowId, now),
  ]
}

/** The flows' part of the every-minute cron. Returns how many runs it published. */
export async function tickRuns(env: Bindings, now: number): Promise<number> {
  const published = await claimDueRuns(env, now)
  await env.DB.batch(settleFinishing(env, null, now))
  return published
}

/** The age in seconds of the oldest run that should have gone on by now; `0` when there is none, or flows are off. */
export async function oldestOverdueRunSeconds(
  env: Bindings,
  now: number,
): Promise<number> {
  if (!previewOn(env, 'flows')) return 0
  const dueAt = await env.DB.prepare(
    `SELECT min(due_at) AS due_at FROM flow_runs
     WHERE status = 'active' AND due_at <= ?1 AND (lease_until IS NULL OR lease_until < ?1)`,
  )
    .bind(now)
    .first<number | null>('due_at')
  return dueAt == null ? 0 : Math.max(0, Math.floor((now - dueAt) / 1000))
}
