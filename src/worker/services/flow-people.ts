import { z } from 'zod'
import { plain } from '../db/client'
import type { Bindings } from '../env'
import type { Flow, FlowStep } from '../flows/definition'
import { keyValueSql, type RunKey, readRunKey } from '../flows/key'
import { findStep } from '../flows/walk'
import { isoTime } from '../http'
import { limits } from '../limits'
import { currentUserId } from '../merges'
import { settleFinishing } from '../pipeline/flow-runs'
import { readSensitive } from '../sensitive'
import { type Actor, recordChange } from './changes'
import { liveVersionId, requireFlow } from './flows'
import { timeCursor } from './refusal'

/** Where people are in flows (docs/FLOWS.md, "People in a flow"): per step, per person, and taking one out. */

const dayMs = 24 * 60 * 60 * 1000

/** What a screen needs to name a step a person is at. */
function placeOf(definition: string | undefined, stepId: string | null) {
  // Written by `publishFlow` only.
  const flow = definition ? (JSON.parse(definition) as Flow) : null
  const step = flow && stepId !== null ? findStep(flow.steps, stepId) : null
  return {
    /** `null`: they have just come in. */
    step_id: stepId,
    /** Of the wait they are in. */
    wait_seconds: step?.type === 'wait' ? step.seconds : null,
  }
}

/** The definitions of these versions, by id. */
async function definitionsOf(
  env: Bindings,
  versionIds: string[],
): Promise<Map<string, { number: number; definition: string }>> {
  if (versionIds.length === 0) return new Map()
  const { results } = await env.DB.prepare(
    `SELECT id, number, definition FROM flow_versions
     WHERE id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify([...new Set(versionIds)]))
    .all<{ id: string; number: number; definition: string }>()
  return new Map(results.map((row) => [row.id, row]))
}

function stepIds(steps: FlowStep[]): string[] {
  return steps.flatMap((step) =>
    step.type === 'condition'
      ? [step.id, ...stepIds(step.yes), ...stepIds(step.no)]
      : [step.id],
  )
}

/**
 * The live version, with the people waiting at each step now and those who
 * passed it in the last 30 days, on any version. `earlier` holds the waits that
 * only an earlier version has and where someone still is.
 */
export async function flowPeople(
  env: Bindings,
  productId: string,
  flowId: string,
  now: number,
) {
  const row = await requireFlow(env, productId, flowId)
  const since = now - limits.flowPeopleDays * dayMs
  // Two parts, each with an index of its own.
  const lately = `r.flow_id = ?1 AND (r.status = 'active' OR (r.status IN ('finished', 'ended') AND r.updated_at >= ?2))`
  const [waiting, passed, entered, heldOut] = await env.DB.batch([
    env.DB.prepare(
      `SELECT version_id, step_id, count(*) AS people FROM flow_runs
       WHERE flow_id = ?1 AND status = 'active' GROUP BY version_id, step_id`,
    ).bind(flowId),
    // A step passed since then means that the run was written since then.
    env.DB.prepare(
      `SELECT s.step_id, count(*) AS people
       FROM flow_runs r JOIN flow_run_steps s ON s.run_id = r.id
       WHERE ${lately} AND s.created_at >= ?2
       GROUP BY s.step_id`,
    ).bind(flowId, since),
    env.DB.prepare(
      `SELECT count(*) AS people FROM flow_runs r
       WHERE ${lately} AND r.created_at >= ?2`,
    ).bind(flowId, since),
    env.DB.prepare(
      'SELECT count(*) AS people FROM flow_holdouts WHERE flow_id = ?1 AND created_at >= ?2',
    ).bind(flowId, since),
  ])
  const at = (waiting?.results ?? []) as {
    version_id: string
    step_id: string | null
    people: number
  }[]
  const through = new Map(
    ((passed?.results ?? []) as { step_id: string; people: number }[]).map(
      (one) => [one.step_id, one.people],
    ),
  )
  const liveId = liveVersionId(row)
  const versions = await definitionsOf(env, [
    ...(liveId === null ? [] : [liveId]),
    ...at.map((one) => one.version_id),
  ])
  const live = liveId === null ? undefined : versions.get(liveId)
  // Written by `publishFlow` only.
  const definition = live ? (JSON.parse(live.definition) as Flow) : null
  const steps = definition ? stepIds(definition.steps) : []

  const here = new Map<string, number>()
  const earlier = new Map<
    string,
    { step_id: string; wait_seconds: number | null; waiting: number }
  >()
  for (const { step_id, version_id, people } of at) {
    if (step_id === null) continue
    if (steps.includes(step_id)) {
      here.set(step_id, (here.get(step_id) ?? 0) + people)
      continue
    }
    const place = placeOf(versions.get(version_id)?.definition, step_id)
    const before = earlier.get(step_id)?.waiting ?? 0
    earlier.set(step_id, { ...place, step_id, waiting: before + people })
  }
  return {
    /** `null` before the first publish. */
    version: live && definition ? { number: live.number, definition } : null,
    days: limits.flowPeopleDays,
    /** Times a person came in during those days. */
    entered:
      (entered?.results[0] as { people: number } | undefined)?.people ?? 0,
    /** Times a person would have come in then and was held out. */
    held_out:
      (heldOut?.results[0] as { people: number } | undefined)?.people ?? 0,
    steps: steps.map((id) => ({
      step_id: id,
      waiting: here.get(id) ?? 0,
      passed: through.get(id) ?? 0,
    })),
    earlier: [...earlier.values()],
  }
}

/**
 * How many did the goal of the live version, of those who entered and of those
 * it held out. Each counts once, from the first time in the days looked at: a
 * second chance is something the two sides do not get equally often. In a flow
 * with a key it is once per value. It starts no earlier than the holdout as it
 * is now, so both sides are from the same days.
 */
export async function flowGoal(
  env: Bindings,
  productId: string,
  flowId: string,
  now: number,
) {
  const row = await requireFlow(env, productId, flowId)
  const liveId = liveVersionId(row)
  const live = liveId && (await definitionsOf(env, [liveId])).get(liveId)
  // Written by `publishFlow` only.
  const flow = live ? (JSON.parse(live.definition) as Flow) : null
  if (!flow?.goal) return { goal: null }
  const { event, days } = flow.goal
  const percent = "json_extract(definition, '$.holdout_percent')"
  const since = await env.DB.prepare(
    `SELECT max(?2, min(created_at)) AS since FROM flow_versions
     WHERE flow_id = ?1 AND number > (
       SELECT coalesce(max(number), 0) FROM flow_versions WHERE flow_id = ?1 AND ${percent} IS NOT ?3
     )`,
  )
    .bind(
      flowId,
      now - limits.flowPeopleDays * dayMs,
      flow.holdout_percent ?? null,
    )
    .first<number>('since')
  const key = flow.key ?? null
  /** Of one side: whoever is in `rows`, and whether they did it from then on. */
  const side = (rows: string) =>
    env.DB.prepare(
      `SELECT count(*) AS people, coalesce(sum(EXISTS (
         SELECT 1 FROM events g
         WHERE g.product_id = ?1 AND g.user_id = p.user_id AND g.name = ?4
           AND g.occurred_at > p.at AND g.occurred_at <= p.at + ?5
           AND (?6 IS NULL OR ?6 || '=' || ${keyValueSql('g.properties', '?6')} = p.of)
       )), 0) AS did
       FROM (
         SELECT r.user_id, CASE WHEN ?6 IS NULL THEN '' ELSE r.run_key END AS of, min(t.occurred_at) AS at
         FROM (${rows}) r
         JOIN events t ON t.product_id = ?1 AND t.event_id = r.event_id
         WHERE ?6 IS NULL OR substr(r.run_key, 1, length(?6) + 1) = ?6 || '='
         GROUP BY 1, 2
       ) p`,
    ).bind(productId, flowId, since, event, days * dayMs, key)
  // As in `flowPeople`: two parts, each with an index of its own.
  const [entered, heldOut] = await env.DB.batch<{
    people: number
    did: number
  }>([
    side(
      `SELECT user_id, event_id, run_key FROM flow_runs
         WHERE flow_id = ?2 AND (status = 'active' OR (status IN ('finished', 'ended') AND updated_at >= ?3))
           AND created_at >= ?3`,
    ),
    side(
      `SELECT user_id, event_id, run_key FROM flow_holdouts
         WHERE flow_id = ?2 AND created_at >= ?3`,
    ),
  ])
  const counts = (result: typeof entered) =>
    result?.results[0] ?? { people: 0, did: 0 }
  return {
    goal: {
      event,
      days,
      /** People who came in, or would have, from here on. */
      since: isoTime(since ?? now),
      entered: counts(entered),
      held_out: counts(heldOut),
    },
  }
}

export const peopleAtFilters = z.object({ after: z.string().optional() })

/** The people at one step, the one whose wait ends first on top, 50 a page. */
export async function peopleAtStep(
  env: Bindings,
  productId: string,
  flowId: string,
  stepId: string,
  query: z.output<typeof peopleAtFilters>,
) {
  await requireFlow(env, productId, flowId)
  const after = timeCursor(query.after, 'after')
  const perPage = limits.peoplePerPage
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.user_id, r.due_at, r.created_at, r.run_key, v.number FROM flow_runs r
     LEFT JOIN flow_versions v ON v.id = r.version_id
     WHERE r.flow_id = ?1 AND r.status = 'active' AND r.step_id = ?2
       AND (?3 IS NULL OR (r.due_at, r.id) > (?3, ?4))
     ORDER BY r.due_at, r.id LIMIT ?5`,
  )
    .bind(flowId, stepId, after?.[0] ?? null, after?.[1] ?? null, perPage + 1)
    .all<{
      id: string
      user_id: string
      due_at: number
      created_at: number
      run_key: string
      number: number | null
    }>()
  const sensitive = await readSensitive(env, productId)
  const page = results.slice(0, perPage)
  const last = page.at(-1)
  return {
    people: page.map((run) => ({
      /** One person can be in a flow more than once, when it takes them every time or has a key. */
      run_id: run.id,
      user_id: run.user_id,
      entered_at: isoTime(run.created_at),
      wait_ends_at: isoTime(run.due_at),
      version: run.number,
      /** Which order, booking or cart it is about; `null` in a flow without a key. */
      key: readRunKey(run.run_key, sensitive),
    })),
    next_after:
      results.length > perPage && last ? `${last.due_at}.${last.id}` : null,
  }
}

/** The flows one person is in now, each with the steps they are at. */
export async function flowsOfPerson(
  env: Bindings,
  productId: string,
  anyId: string,
) {
  const userId = await currentUserId(env, productId, anyId)
  const { results } = await env.DB.prepare(
    `SELECT r.flow_id, f.name, r.version_id, r.step_id, r.run_key, count(*) AS times,
       min(r.due_at) AS due_at, min(r.created_at) AS entered_at
     FROM flow_runs r JOIN flows f ON f.id = r.flow_id
     WHERE r.product_id = ?1 AND r.user_id = ?2 AND r.status = 'active'
     GROUP BY r.flow_id, r.version_id, r.step_id, r.run_key
     ORDER BY entered_at, r.flow_id, due_at`,
  )
    .bind(productId, userId)
    .all<{
      flow_id: string
      name: string
      version_id: string
      step_id: string | null
      run_key: string
      times: number
      due_at: number
      entered_at: number
    }>()
  const [sensitive, versions] = await Promise.all([
    readSensitive(env, productId),
    definitionsOf(
      env,
      results.map((row) => row.version_id),
    ),
  ])
  type At = ReturnType<typeof placeOf> & {
    /** How many times they are at this step, in a flow that takes them every time. */
    times: number
    /** As in `peopleAtStep`. */
    key: RunKey | null
    entered_at: string
    /** When the first of them goes on. */
    wait_ends_at: string
  }
  const flows = new Map<string, { id: string; name: string; at: At[] }>()
  for (const row of results) {
    const flow = flows.get(row.flow_id) ?? {
      id: row.flow_id,
      name: row.name,
      at: [],
    }
    flows.set(row.flow_id, flow)
    flow.at.push({
      ...placeOf(versions.get(row.version_id)?.definition, row.step_id),
      times: row.times,
      key: readRunKey(row.run_key, sensitive),
      entered_at: isoTime(row.entered_at),
      wait_ends_at: isoTime(row.due_at),
    })
  }
  return { flows: [...flows.values()] }
}

/**
 * "Remove from flow": the person leaves it now, and what it still had waiting
 * for them is not sent. The next event that starts the flow takes them in again.
 */
export async function removeFromFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  anyId: string,
  flowId: string,
): Promise<{ removed: boolean }> {
  const userId = await currentUserId(env, productId, anyId)
  const flow = await requireFlow(env, productId, flowId)
  const now = Date.now()
  const [left] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE flow_runs SET status = 'ended', exit_reason = 'removed_from_flow', step_id = NULL,
         due_at = NULL, lease_until = NULL, updated_at = ?4
       WHERE product_id = ?1 AND user_id = ?2 AND flow_id = ?3 AND status = 'active'`,
    ).bind(productId, userId, flowId, now),
    plain(
      env,
      recordChange(env, {
        productId,
        actor,
        action: 'removed',
        target: 'user',
        userId,
        details: { name: flow.name },
        now,
      }),
    ),
    ...settleFinishing(env, flowId, now),
  ])
  return { removed: (left?.meta.changes ?? 0) > 0 }
}
