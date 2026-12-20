import type { Bindings } from '../env'
import { type EventMessage, eventTimes } from './event-message'
import { upsertProfile } from './profiles'

/**
 * Step 1 of the events consumer (PRD section 6): store the event, the profile
 * and the event name in one `db.batch()`. Every statement is safe to run twice,
 * so a redelivered message or a replayed `event_id` writes nothing new.
 */
export async function storeEvent(
  env: Bindings,
  event: EventMessage,
  now: number,
): Promise<void> {
  const { occurredAt, receivedAt } = eventTimes(
    event.occurred_at,
    event.received_at,
  )
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (product_id, event_id) DO NOTHING`,
    ).bind(
      event.product_id,
      event.event_id,
      event.name,
      event.user_id,
      occurredAt,
      receivedAt,
      JSON.stringify(event.properties),
    ),
    upsertProfile(env, event.product_id, event.user_id, event.traits, now),
    // Read from the stored row, not the message: a replay of the same
    // event_id with a later received_at leaves first and last seen as they were.
    env.DB.prepare(
      `INSERT INTO event_names (product_id, name, first_seen_at, last_seen_at)
       SELECT product_id, name, received_at, received_at FROM events
       WHERE product_id = ?1 AND event_id = ?2
       ON CONFLICT (product_id, name) DO UPDATE SET
         first_seen_at = min(first_seen_at, excluded.first_seen_at),
         last_seen_at = max(last_seen_at, excluded.last_seen_at)`,
    ).bind(event.product_id, event.event_id),
  ])
}

/**
 * The events consumer for one `event` message. Throws on any error, so the
 * caller retries the message; after `max_retries` it goes to `catalyst-dlq`.
 */
export async function processEvent(
  env: Bindings,
  event: EventMessage,
  now: number,
): Promise<void> {
  await storeEvent(env, event, now)

  // Stage 9 (KWIK-1725) adds rule matching here, PRD section 6 steps 2 to 5:
  // stop when occurred_at is more than 24 hours before received_at
  // (limits.eventAgeThatMayStartRuleMs), match the product's enabled rules
  // for event.name, insert-or-ignore one delivery per match, publish the
  // queued ones to catalyst-sends.
}
