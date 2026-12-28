import { listChannels } from '../channels'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { previewOn } from '../preview'
import type { DeliveryMessage } from './deliveries'
import { tickRuns } from './flow-runs'
import { tickPace } from './pace'

/**
 * The every-minute cron after its heartbeat (PRD section 6, "The cron"):
 * repair rows whose lease ran out, then claim the due `scheduled` rows and
 * publish them to `catalyst-sends`. Waits and retries live only here, as
 * rows with a `due_at`: no delayed queue message, no queue retry of a send.
 */

export type TickResult = {
  /** `queued` rows whose lease ran out, put back to `scheduled`. */
  requeued: number
  /** `sending` rows whose lease ran out on an idempotent kind, put back to `scheduled`. */
  retried: number
  /** `sending` rows whose lease ran out and that end `failed`. */
  ended: number
  /** Rows claimed and published this tick. */
  published: number
  /** People in flows whose next step was due (`flow-runs.ts`). */
  runs: number
}

const outcomeUnknownDetail =
  'The send was cut off before its result was stored, and this channel cannot tell a repeat from a new message, so it was not sent again.'

const retriesExhaustedDetail =
  'The last attempt was cut off before its result was stored.'

const cutOffDetail =
  'The send was cut off before its result was stored; trying again.'

/**
 * 1. Repair. A `queued` row whose lease ran out was never attempted: it goes
 * back to `scheduled`, due now. A flow's message keeps its `due_at`, which says
 * how long it has been held while flows were off. A `sending` row whose lease ran out may have
 * reached the provider: for a kind that is `idempotent` (the provider dedupes
 * on the delivery id) it goes back to `scheduled`, due now, unless it has used
 * every attempt; for any other kind it ends `failed: outcome_unknown`.
 * Catalyst prefers one missed message to a duplicate. Either way it may have
 * been sent, and `may_be_sent` keeps that for a flow that asks.
 *
 * One batch, so it runs as one transaction. Every statement re-checks the
 * status and the lease, so two ticks at once change each row once.
 */
export async function repairStuck(
  env: Bindings,
  now: number,
): Promise<Omit<TickResult, 'published' | 'runs'>> {
  const idempotentKinds = JSON.stringify(
    listChannels()
      .filter((adapter) => adapter.idempotent)
      .map((adapter) => adapter.kind),
  )
  const idempotent = `channel_id IN (SELECT id FROM channels WHERE kind IN (SELECT value FROM json_each(?3)))`
  const due = 'due_at = CASE WHEN flow_run_id IS NULL THEN ?1 ELSE due_at END'
  const [requeued, retried, exhausted, unknown] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE deliveries SET status = 'scheduled', ${due}, lease_until = NULL, updated_at = ?1
       WHERE status = 'queued' AND lease_until < ?1`,
    ).bind(now),
    env.DB.prepare(
      `UPDATE deliveries SET status = 'scheduled', may_be_sent = 1, ${due}, lease_until = NULL, last_error = ?4, updated_at = ?1
       WHERE status = 'sending' AND lease_until < ?1 AND attempts < ?2 AND ${idempotent}`,
    ).bind(now, limits.sendAttempts, idempotentKinds, cutOffDetail),
    env.DB.prepare(
      `UPDATE deliveries SET status = 'failed', may_be_sent = 1, reason = 'retries_exhausted', last_error = ?4, lease_until = NULL, updated_at = ?1
       WHERE status = 'sending' AND lease_until < ?1 AND attempts >= ?2 AND ${idempotent}
       RETURNING id`,
    ).bind(now, limits.sendAttempts, idempotentKinds, retriesExhaustedDetail),
    // What is left: a kind that is not idempotent, or one no file registers any more.
    env.DB.prepare(
      `UPDATE deliveries SET status = 'failed', may_be_sent = 1, reason = 'outcome_unknown', last_error = ?2, lease_until = NULL, updated_at = ?1
       WHERE status = 'sending' AND lease_until < ?1
       RETURNING id`,
    ).bind(now, outcomeUnknownDetail),
  ])
  return {
    requeued: requeued?.meta.changes ?? 0,
    retried: retried?.meta.changes ?? 0,
    // Not `meta.changes`: it also counts the message events the trigger adds.
    ended: (exhausted?.results.length ?? 0) + (unknown?.results.length ?? 0),
  }
}

/**
 * 2. Claim due rows, oldest `due_at` first, in pages of 100, at most 1000 a
 * tick. Each page is one conditional `UPDATE … RETURNING` to `queued` with a
 * 10 minute lease, then one `sendBatch`. Only rows this update changed are
 * published, so two ticks at once never publish the same row; and a row
 * published twice is still sent once, by the claim in `dispatch`.
 *
 * If a `sendBatch` fails the rows stay `queued`, and the repair above sends
 * them again once their lease runs out.
 *
 * The messages of rules and of flows are claimed apart, 1000 of each, so a
 * pile of flow messages never makes a rule's message wait. Within each the
 * transactional ones go first, also before a marketing one that is due longer.
 *
 * Three things keep a page from reading every waiting row. The `+` stops SQLite
 * from walking all `scheduled` rows by their status instead of looking up the
 * 100 ids. `ORDER BY due_at` alone comes straight from the index; a second
 * column would sort all rows due at the same moment, so their order is open.
 * And left to itself SQLite looks for the transactional ones among all due.
 */
export async function claimDue(
  env: Bindings,
  now: number,
  of: 'rules' | 'flows' = 'rules',
): Promise<number> {
  const kind = `flow_run_id IS ${of === 'rules' ? 'NULL' : 'NOT NULL'}`
  const page = limits.dueRowsPerPage
  let published = 0
  let transactional = true
  while (published < limits.dueRowsPerTick) {
    const size = Math.min(page, limits.dueRowsPerTick - published)
    const { results } = await env.DB.prepare(
      `UPDATE deliveries SET status = 'queued', lease_until = ?2, updated_at = ?1
       WHERE +status = 'scheduled' AND id IN (
         SELECT id FROM deliveries ${transactional ? 'INDEXED BY deliveries_transactional_due' : ''}
         WHERE status = 'scheduled' AND due_at <= ?1 AND ${kind}
           ${transactional ? 'AND transactional = 1' : ''}
         ORDER BY due_at
         LIMIT ?3
       )
       RETURNING id`,
    )
      .bind(now, now + limits.leaseQueuedMs, size)
      .all<{ id: string }>()
    if (results.length > 0) {
      await env.SENDS.sendBatch(
        results.map((row) => ({
          body: { type: 'delivery', id: row.id } satisfies DeliveryMessage,
          contentType: 'json' as const,
        })),
      )
    }
    published += results.length
    if (results.length === size) continue
    if (!transactional) break
    transactional = false
  }
  return published
}

/** The cron's work after the heartbeat. `now` is UTC milliseconds from the caller. */
export async function tick(env: Bindings, now: number): Promise<TickResult> {
  const result = { ...(await repairStuck(env, now)), published: 0, runs: 0 }
  try {
    result.published += await tickPace(env, now)
  } catch (error) {
    // What is still due goes out below, and `dispatch` keeps the pace too.
    console.log(
      JSON.stringify({
        event: 'cron_pace_failed',
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
  result.published += await claimDue(env, now)
  if (!previewOn(env, 'flows')) return result
  try {
    result.published += await claimDue(env, now, 'flows')
    result.runs = await tickRuns(env, now)
  } catch (error) {
    // The rules' part is done, and the next tick finds the same rows.
    console.log(
      JSON.stringify({
        event: 'cron_flows_failed',
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
  return result
}

/**
 * The age in seconds of the oldest `scheduled` row whose `due_at` has passed;
 * `0` when there is none. A flow's message that is held is not late.
 */
export async function oldestOverdueSeconds(
  env: Bindings,
  now: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT min(due_at) AS due_at FROM deliveries WHERE status = 'scheduled' AND due_at <= ?1
       AND (flow_run_id IS NULL OR ?2)`,
  )
    .bind(now, previewOn(env, 'flows') ? 1 : 0)
    .first<{ due_at: number | null }>()
  if (row?.due_at == null) return 0
  return Math.max(0, Math.floor((now - row.due_at) / 1000))
}
