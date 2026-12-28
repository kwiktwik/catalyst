import { and, asc, desc, eq, lt, lte, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { type DeliveryStatus, eventNames, events } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { currentUserId } from '../merges'
import { isMessage } from '../pipeline/converted'
import { type Outcome, readOutcomes, shownOutcome } from '../pipeline/outcomes'
import { readSensitive, type Sensitive } from '../sensitive'
import { notFound, timeCursor } from './refusal'

/** Reading events, for `/api` and `/mcp`. */

type EventRow = typeof events.$inferSelect

export function parseObject(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw)
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

type Listener = {
  rule_id: string
  /** Also for a deleted rule. `null` only if the row is gone. */
  rule_name: string | null
  /** The message it made, `null` when there is none (any more). */
  delivery: { id: string; status: DeliveryStatus } | null
}

type ListenerFlow = {
  flow_id: string
  /** Also for a deleted flow. `null` only if the row is gone. */
  flow_name: string | null
  /** The messages it made for this event so far, oldest first. */
  deliveries: { id: string; status: DeliveryStatus }[]
}

type OutcomeJson<T = Outcome> = T extends { rule_id: string }
  ? T & Listener
  : T extends { flow_id: string }
    ? T & ListenerFlow
    : T

function eventJson(
  row: EventRow,
  outcomes: OutcomeJson[] | null,
  sensitive: Sensitive,
) {
  return {
    event_id: row.eventId,
    name: row.name,
    user_id: row.userId,
    occurred_at: isoTime(row.occurredAt),
    received_at: isoTime(row.receivedAt),
    properties: sensitive.properties(parseObject(row.properties)),
    /** Sent from Home to try things out. It started no rule and no flow. */
    sample: row.sample,
    /** What the event did, per rule and flow. `null`: not recorded. Empty: nothing listened. */
    outcomes,
  }
}

/** Events as they are shown, sensitive values as dots, with what each did: the names of the rules and flows, and the messages they made. */
export async function eventsJson(
  env: Bindings,
  productId: string,
  rows: EventRow[],
) {
  const read = rows.map((row) => ({
    row,
    outcomes: readOutcomes(row.outcomes),
  }))
  const ruleIds = new Set<string>()
  const flowIds = new Set<string>()
  const matchedEvents: string[] = []
  for (const { row, outcomes } of read) {
    for (const item of outcomes ?? []) {
      if ('rule_id' in item) ruleIds.add(item.rule_id)
      if ('flow_id' in item) flowIds.add(item.flow_id)
    }
    if (outcomes?.some((item) => item.result === 'matched')) {
      matchedEvents.push(row.eventId)
    }
  }
  const namesOf = async (table: 'rules' | 'flows', ids: Set<string>) =>
    ids.size === 0
      ? []
      : env.DB.prepare(
          `SELECT id, name FROM ${table}
           WHERE product_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
        )
          .bind(productId, JSON.stringify([...ids]))
          .all<{ id: string; name: string }>()
          .then((answer) => answer.results)
  const [sensitive, ruleNames, flowNames, made] = await Promise.all([
    readSensitive(env, productId),
    namesOf('rules', ruleIds),
    namesOf('flows', flowIds),
    matchedEvents.length === 0
      ? []
      : // `+`: sorted by an index on `created_at`, it would read every message of the product.
        env.DB.prepare(
          `SELECT id, rule_id, event_id, status FROM deliveries
           WHERE product_id = ?1 AND event_id IN (SELECT value FROM json_each(?2)) AND ${isMessage}
           ORDER BY +created_at, rowid`,
        )
          .bind(productId, JSON.stringify(matchedEvents))
          .all<{
            id: string
            rule_id: string
            event_id: string
            status: DeliveryStatus
          }>()
          .then((answer) => answer.results),
  ])
  const nameOf = new Map(
    [...ruleNames, ...flowNames].map(({ id, name }) => [id, name]),
  )
  const key = (ruleId: string, eventId: string) => `${ruleId}\n${eventId}`
  // One of a rule, any number of a flow.
  const messagesOf = new Map<string, { id: string; status: DeliveryStatus }[]>()
  for (const { id, status, rule_id, event_id } of made) {
    const of = key(rule_id, event_id)
    messagesOf.set(of, [...(messagesOf.get(of) ?? []), { id, status }])
  }
  return read.map(({ row, outcomes }) =>
    eventJson(
      row,
      outcomes
        ?.map((item) => shownOutcome(item, sensitive))
        .map(
          (item): OutcomeJson =>
            'rule_id' in item
              ? {
                  ...item,
                  rule_name: nameOf.get(item.rule_id) ?? null,
                  delivery:
                    messagesOf.get(key(item.rule_id, row.eventId))?.[0] ?? null,
                }
              : 'flow_id' in item
                ? {
                    ...item,
                    flow_name: nameOf.get(item.flow_id) ?? null,
                    deliveries:
                      messagesOf.get(key(item.flow_id, row.eventId)) ?? [],
                  }
                : item,
        ) ?? null,
      sensitive,
    ),
  )
}

export type EventJson = Awaited<ReturnType<typeof eventsJson>>[number]

export const eventFilters = z.object({
  before: z.string().optional(),
  name: z.string().max(limits.eventName.max).optional(),
  user_id: z.string().max(limits.userId.max).optional(),
  event_id: z.string().max(limits.eventId.max).optional(),
})

export const eventsPerPage = 50

/**
 * `received_at` for the events of one user. The `+` keeps SQLite off the
 * indexes on it, which would read the events of everybody; it takes the user's
 * and sorts those.
 */
export const receivedAtOfUser = sql<number>`+${events.receivedAt}`

/** Newest first by `received_at`, 50 a page; `next_before` fetches the next page. */
export async function listEvents(
  env: Bindings,
  productId: string,
  query: z.output<typeof eventFilters>,
) {
  const before = timeCursor(query.before)
  const where: SQL[] = [eq(events.productId, productId)]
  if (query.name) where.push(eq(events.name, query.name))
  if (query.user_id) {
    const userId = await currentUserId(env, productId, query.user_id)
    where.push(eq(events.userId, userId))
  }
  if (query.event_id) where.push(eq(events.eventId, query.event_id))
  const at = query.user_id
    ? receivedAtOfUser
    : sql<number>`${events.receivedAt}`
  if (before) {
    const [receivedAt, eventId] = before
    const older = or(
      lt(at, receivedAt),
      and(eq(at, receivedAt), lt(events.eventId, eventId)),
    )
    // SQLite starts at the cursor only with a bound outside the OR. Without it, it reads every newer event again.
    if (older) where.push(lte(at, receivedAt), older)
  }
  const rows = await getDb(env)
    .select()
    .from(events)
    .where(and(...where))
    .orderBy(desc(at), desc(events.eventId))
    .limit(eventsPerPage + 1)
  const page = rows.slice(0, eventsPerPage)
  const last = page.at(-1)
  return {
    events: await eventsJson(env, productId, page),
    next_before:
      rows.length > eventsPerPage && last
        ? `${last.receivedAt}.${last.eventId}`
        : null,
  }
}

export async function readEvent(
  env: Bindings,
  productId: string,
  eventId: string,
): Promise<EventJson> {
  const rows = await getDb(env)
    .select()
    .from(events)
    .where(and(eq(events.productId, productId), eq(events.eventId, eventId)))
    .limit(1)
  const [event] = await eventsJson(env, productId, rows)
  if (!event) throw notFound('There is no event with this id.')
  return event
}

/** Each event name once, with the first and last time one was received. */
export async function listEventNames(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select()
    .from(eventNames)
    .where(eq(eventNames.productId, productId))
    .orderBy(asc(eventNames.name))
  return rows.map((row) => ({
    name: row.name,
    first_seen_at: isoTime(row.firstSeenAt),
    last_seen_at: isoTime(row.lastSeenAt),
    /** Only sample events had this name so far. */
    sample: row.sample,
  }))
}
