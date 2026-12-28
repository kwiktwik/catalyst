import type { Bindings } from '../env'
import { limits } from '../limits'
import { currentId } from '../merges'
import { previewOn } from '../preview'
import { type DeliveryMessage, deliveryId } from './deliveries'
import { type EventMessage, eventTimes } from './event-message'
import { decideFlows, type FlowEventMessage } from './flow-events'
import { storedConditions, tooOld } from './match'
import { mergeOutcomes, readOutcomes, ruleOutcome } from './outcomes'
import { upsertProfile } from './profiles'

/**
 * Step 1 of the events consumer (PRD section 6): store the event, the profile
 * and the event name in one `db.batch()`. Every statement is safe to run twice,
 * so a redelivered message or a replayed `event_id` writes nothing new. An event
 * for an id that was merged is stored for the person it is part of.
 */
export async function storeEvent(
  env: Bindings,
  event: EventMessage,
  now: number,
  /** `true` only for the event Home sends (`api/status.ts`): it is stored and never matched. */
  sample = false,
): Promise<void> {
  // Closed for flows when it can start none. Otherwise a replay, once flows
  // are on, would start what this first copy did not.
  const flowsDecidedAt = previewOn(env, 'flows') && !sample ? null : now
  const { occurredAt, receivedAt } = eventTimes(
    event.occurred_at,
    event.received_at,
  )
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties, sample, flows_decided_at)
       VALUES (?1, ?2, ?3, ${currentId('?1', '?4')}, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT (product_id, event_id) DO NOTHING`,
    ).bind(
      event.product_id,
      event.event_id,
      event.name,
      event.user_id,
      occurredAt,
      receivedAt,
      JSON.stringify(event.properties),
      sample ? 1 : 0,
      flowsDecidedAt,
    ),
    upsertProfile(
      env,
      event.product_id,
      event.user_id,
      event.traits,
      now,
      receivedAt,
    ),
    // Read from the stored row, not the message: a replay of the same
    // event_id with a later received_at leaves first and last seen as they were.
    // The first real event of a name takes it over from the samples; a sample
    // changes nothing on a name the app sends.
    env.DB.prepare(
      `INSERT INTO event_names (product_id, name, first_seen_at, last_seen_at, sample)
       SELECT product_id, name, received_at, received_at, sample FROM events
       WHERE product_id = ?1 AND event_id = ?2
       ON CONFLICT (product_id, name) DO UPDATE SET
         first_seen_at = CASE WHEN sample > excluded.sample THEN excluded.first_seen_at
           ELSE min(first_seen_at, excluded.first_seen_at) END,
         last_seen_at = CASE WHEN sample > excluded.sample THEN excluded.last_seen_at
           ELSE max(last_seen_at, excluded.last_seen_at) END,
         sample = excluded.sample
       WHERE sample >= excluded.sample`,
    ).bind(event.product_id, event.event_id),
  ])
}

/**
 * The events consumer for one `event` message. Throws on any error, so the
 * caller retries the message; after `max_retries` it goes to `catalyst-dlq`.
 *
 * Rules come first and are stored and published before flows are looked at. A
 * flow error is caught, and the flow part goes back on the queue by itself, so
 * it never stops or repeats a rule.
 */
export async function processEvent(
  env: Bindings,
  event: EventMessage,
  now: number,
): Promise<void> {
  // Accepted before the product was deleted, or by a key an isolate still had
  // cached: dropped. Storing it would leave rows behind, or fail once the
  // prune has removed the product.
  const product = await env.DB.prepare(
    'SELECT 1 AS live FROM products WHERE id = ?1 AND deleted_at IS NULL',
  )
    .bind(event.product_id)
    .first<{ live: number }>()
  if (!product) return
  await storeEvent(env, event, now)
  await matchRules(env, event, now)
  if (!previewOn(env, 'flows')) return
  try {
    await decideFlows(env, event, now)
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'event_flows_failed',
        product_id: event.product_id,
        event_id: event.event_id,
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
    await env.EVENTS.send(
      {
        type: 'flow_event',
        product_id: event.product_id,
        event_id: event.event_id,
      } satisfies FlowEventMessage,
      { contentType: 'json' },
    )
  }
}

function parseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

type RuleRow = {
  id: string
  conditions: string
  wait_seconds: number
  channel_id: string
  transactional: number
}

/**
 * How often `outcomes` is written, when another run of the same event wrote in
 * between. Two D1 calls each: an event makes at most 11, its flows included
 * (docs/FLOWS.md, "D1 calls").
 */
const outcomeTries = 2

/**
 * Writes the deliveries this run makes and what the event did, in one batch.
 *
 * `outcomes` is read, merged and written only if nobody changed it since, so
 * two runs of the same event at once cannot drop each other's results. A run
 * that dies in between is redelivered and merges again.
 */
async function writeMatches(
  env: Bindings,
  event: EventMessage,
  inserts: D1PreparedStatement[],
  now: Parameters<typeof mergeOutcomes>[2],
): Promise<void> {
  let deliveries = inserts
  for (let tries = 0; tries < outcomeTries; tries++) {
    const row = await env.DB.prepare(
      `SELECT outcomes, (
         SELECT json_group_array(rule_id) FROM deliveries
         WHERE product_id = ?1 AND event_id = ?2 AND flow_run_id IS NULL
       ) AS delivered
       FROM events WHERE product_id = ?1 AND event_id = ?2`,
    )
      .bind(event.product_id, event.event_id)
      .first<{ outcomes: string | null; delivered: string }>()
    const writes = [...deliveries]
    // No row: the user was deleted a moment ago, and what happened goes with them.
    if (row) {
      const outcomes = JSON.stringify(
        mergeOutcomes(
          readOutcomes(row.outcomes),
          JSON.parse(row.delivered) as string[],
          now,
        ),
      )
      if (outcomes !== row.outcomes) {
        writes.push(
          env.DB.prepare(
            `UPDATE events SET outcomes = ?3
             WHERE product_id = ?1 AND event_id = ?2 AND outcomes IS ?4`,
          ).bind(event.product_id, event.event_id, outcomes, row.outcomes),
        )
      }
    }
    if (writes.length === 0) return
    const results = await env.DB.batch(writes)
    if (writes.length === deliveries.length) return
    if (results.at(-1)?.meta.changes !== 0) return
    deliveries = []
  }
  // The messages are stored; only the explanation is behind.
  console.log(
    JSON.stringify({
      event: 'event_outcomes_contended',
      product_id: event.product_id,
      event_id: event.event_id,
    }),
  )
}

/**
 * Steps 2 to 5 of the events consumer (PRD section 6). Safe to run twice:
 * the delivery id is derived from the rule and the event, so a second insert
 * is ignored, and a second publish is let through once by the claim in dispatch.
 */
export async function matchRules(
  env: Bindings,
  event: EventMessage,
  now: number,
): Promise<void> {
  const { occurredAt, receivedAt } = eventTimes(
    event.occurred_at,
    event.received_at,
  )
  // 2. An old event (an import of history) is stored and starts no rule.
  if (tooOld(occurredAt, receivedAt)) {
    await writeMatches(env, event, [], 'too_old')
    return
  }

  // 3. The product's enabled rules for this event, against the properties and
  // the merged traits. One that became a flow is left to `decideFlows`.
  const { results: rules } = await env.DB.prepare(
    `SELECT id, conditions, wait_seconds, channel_id, transactional FROM rules
     WHERE product_id = ?1 AND event_name = ?2 AND enabled = 1 AND deleted_at IS NULL
       AND retired_at IS NULL`,
  )
    .bind(event.product_id, event.name)
    .all<RuleRow>()

  const profile =
    rules.length > 0
      ? await env.DB.prepare(
          `SELECT traits FROM profiles WHERE product_id = ?1 AND user_id = ${currentId('?1', '?2')}`,
        )
          .bind(event.product_id, event.user_id)
          .first<{ traits: string }>()
      : null
  const input = {
    properties: event.properties,
    traits: parseObject(profile?.traits),
  }
  const outcomes = rules.map((rule) => {
    const conditions = storedConditions.safeParse(JSON.parse(rule.conditions))
    return ruleOutcome(
      rule.id,
      conditions.success ? conditions.data : null,
      input,
    )
  })
  const matched = rules.filter(
    (_, index) => outcomes[index]?.result === 'matched',
  )

  // 4. One delivery per matching rule, insert-or-ignore, and what the event did.
  const inserts = await Promise.all(
    matched.map(async (rule) => {
      const wait = rule.wait_seconds * 1000
      const status = wait === 0 ? 'queued' : 'scheduled'
      const dueAt = receivedAt + wait
      const leaseUntil = wait === 0 ? now + limits.leaseQueuedMs : null
      return env.DB.prepare(
        `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, lease_until, created_at, updated_at, transactional)
         VALUES (?1, ?2, ?3, ?4, ${currentId('?2', '?5')}, ?6, ?7, ?8, 0, ?9, ?10, ?10, ?11)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        await deliveryId(rule.id, event.event_id),
        event.product_id,
        rule.id,
        event.event_id,
        event.user_id,
        rule.channel_id,
        status,
        dueAt,
        leaseUntil,
        now,
        rule.transactional,
      )
    }),
  )
  await writeMatches(env, event, inserts, outcomes)

  // 5. Publish every queued delivery of this event, also one an earlier run inserted and died before publishing.
  const { results: queued } = await env.DB.prepare(
    `SELECT id FROM deliveries
     WHERE product_id = ?1 AND event_id = ?2 AND status = 'queued' AND flow_run_id IS NULL`,
  )
    .bind(event.product_id, event.event_id)
    .all<{ id: string }>()
  if (queued.length > 0) {
    await env.SENDS.sendBatch(
      queued.map((row) => ({
        body: { type: 'delivery', id: row.id } satisfies DeliveryMessage,
        contentType: 'json' as const,
      })),
    )
  }
}
