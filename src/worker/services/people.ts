import { and, desc, eq, inArray, lt, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { addressSpelling, usersWithAddress } from '../addresses'
import { type ChannelAdapter, listChannels, listMediums } from '../channels'
import { getDb } from '../db/client'
import {
  deliveries,
  events,
  profiles,
  type SuppressionSource,
} from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { listSuppressions, suppress, unsuppress } from '../suppressions'
import { deleteUser } from '../user-data'
import { type Actor, recordChange } from './changes'
import {
  type EventJson,
  eventsJson,
  eventsPerPage,
  parseObject,
} from './events'
import { type DeliveryJson, deliveryJson, joinedSelect } from './messages'
import { invalid, invalidBefore, timeCursor } from './refusal'

/** People and what happened to them, for `/api` and `/mcp`. */

/** A user's traits, the mediums they can be reached on, and what they unsubscribed from. An unknown user is `profile: null`, not an error. */
export async function readPerson(
  env: Bindings,
  productId: string,
  userId: string,
) {
  const [[profile], unsubscribed] = await Promise.all([
    getDb(env)
      .select()
      .from(profiles)
      .where(
        and(eq(profiles.productId, productId), eq(profiles.userId, userId)),
      )
      .limit(1),
    listSuppressions(env, productId, userId),
  ])
  return {
    user_id: userId,
    profile: profile
      ? {
          traits: parseObject(profile.traits),
          created_at: isoTime(profile.createdAt),
          updated_at: isoTime(profile.updatedAt),
        }
      : null,
    /** The mediums a person has an address on: one switch each. */
    mediums: listMediums({ perUser: true }),
    unsubscribed: unsubscribed.map((row) => ({
      medium: row.medium,
      source: row.source,
      created_at: isoTime(row.createdAt),
    })),
  }
}

/** A user's latest 50 events, newest first. */
export async function latestEventsOf(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<EventJson[]> {
  const rows = await getDb(env)
    .select()
    .from(events)
    .where(and(eq(events.productId, productId), eq(events.userId, userId)))
    .orderBy(desc(events.receivedAt), desc(events.eventId))
    .limit(eventsPerPage)
  return eventsJson(env, productId, rows)
}

export const peopleFilters = z.object({
  before: z.string().optional(),
  search: z.string().max(limits.channelFieldChars).optional(),
})

export const timelineFilters = z.object({ before: z.string().optional() })

/** One kind per trait that holds an address: two kinds that read `phone` find the same people. */
function addressKinds(): ChannelAdapter[] {
  const byTrait = new Map<string, ChannelAdapter>()
  for (const adapter of listChannels()) {
    if (adapter.recipientTrait && !byTrait.has(adapter.recipientTrait)) {
      byTrait.set(adapter.recipientTrait, adapter)
    }
  }
  return [...byTrait.values()]
}

/**
 * Last updated first, 50 a page. `search` keeps the users whose id starts with
 * it, and those with exactly that address in a trait a channel kind sends to.
 */
export async function listPeople(
  env: Bindings,
  productId: string,
  query: z.output<typeof peopleFilters>,
) {
  const search = query.search?.trim() ?? ''
  const before = timeCursor(query.before)

  const kinds = addressKinds()
  const where: SQL[] = [eq(profiles.productId, productId)]
  if (search !== '') {
    const found = await Promise.all(
      kinds
        .filter((adapter) => addressSpelling(adapter, search) !== null)
        .map((adapter) => usersWithAddress(env, productId, adapter, search)),
    )
    // A range, not LIKE: exact case, no wildcards, and it reads the primary key.
    const starts = sql`(${profiles.userId} >= ${search} AND ${profiles.userId} < ${search} || char(1114111))`
    const ids = [...new Set(found.flat())]
    where.push(
      ids.length === 0
        ? starts
        : sql`(${starts} OR ${profiles.userId} IN (SELECT value FROM json_each(${JSON.stringify(ids)})))`,
    )
  }
  if (before) {
    const [updatedAt, userId] = before
    const older = or(
      lt(profiles.updatedAt, updatedAt),
      and(eq(profiles.updatedAt, updatedAt), lt(profiles.userId, userId)),
    )
    if (older) where.push(older)
  }
  const perPage = limits.peoplePerPage
  const rows = await getDb(env)
    .select()
    .from(profiles)
    .where(and(...where))
    .orderBy(desc(profiles.updatedAt), desc(profiles.userId))
    .limit(perPage + 1)
  const page = rows.slice(0, perPage)
  const last = page.at(-1)
  return {
    users: page.map((row) => ({
      user_id: row.userId,
      traits: JSON.parse(row.traits) as Record<string, unknown>,
      created_at: isoTime(row.createdAt),
      updated_at: isoTime(row.updatedAt),
    })),
    /** The traits `search` also matches exactly: `email`, `phone`. */
    address_traits: kinds.flatMap((adapter) => adapter.recipientTrait ?? []),
    next_before:
      rows.length > perPage && last ? `${last.updatedAt}.${last.userId}` : null,
  }
}

type TimelineRow = {
  type: 'event' | 'message' | 'unsubscribe'
  at: number
  id: string
  source: SuppressionSource | null
}

type TimelineItem =
  | {
      type: 'event'
      at: string
      event: EventJson
    }
  | { type: 'message'; at: string; delivery: DeliveryJson }
  | {
      type: 'unsubscribe'
      at: string
      medium: string
      source: SuppressionSource
    }

/** One user's events, messages and unsubscribes together, newest first, 50 a page. */
export async function readTimeline(
  env: Bindings,
  productId: string,
  userId: string,
  before: string | undefined,
) {
  // `<ms>.<type>.<id>`: at the same time a message comes above its event.
  const cursor =
    before == null
      ? null
      : /^(\d{1,16})\.(event|message|unsubscribe)\.(.+)$/s.exec(before)
  if (before != null && cursor == null) throw invalidBefore()
  const perPage = limits.timelinePerPage
  const { results } = await env.DB.prepare(
    `SELECT type, at, id, source FROM (
       SELECT 'event' AS type, received_at AS at, event_id AS id, NULL AS source
         FROM events WHERE product_id = ?1 AND user_id = ?2
       UNION ALL
       SELECT 'message', created_at, id, NULL
         FROM deliveries WHERE product_id = ?1 AND user_id = ?2
       UNION ALL
       SELECT 'unsubscribe', created_at, medium, source
         FROM suppressions WHERE product_id = ?1 AND user_id = ?2
           AND medium IN (SELECT value FROM json_each(?3))
     )
     WHERE ?4 IS NULL OR (at, type, id) < (?4, ?5, ?6)
     ORDER BY at DESC, type DESC, id DESC LIMIT ?7`,
  )
    .bind(
      productId,
      userId,
      JSON.stringify(listMediums()),
      cursor ? Number(cursor[1]) : null,
      cursor?.[2] ?? null,
      cursor?.[3] ?? null,
      perPage + 1,
    )
    .all<TimelineRow>()
  const page = results.slice(0, perPage)
  const idsOf = (type: TimelineRow['type']) =>
    page.filter((row) => row.type === type).map((row) => row.id)
  const [eventRows, messageRows] = await Promise.all([
    getDb(env)
      .select()
      .from(events)
      .where(
        and(
          eq(events.productId, productId),
          inArray(events.eventId, idsOf('event')),
        ),
      )
      .then((rows) => eventsJson(env, productId, rows)),
    joinedSelect(env).where(
      and(
        eq(deliveries.productId, productId),
        inArray(deliveries.id, idsOf('message')),
      ),
    ),
  ])
  const eventOf = new Map(eventRows.map((row) => [row.event_id, row]))
  const messageOf = new Map(
    messageRows.map((row) => [row.delivery.id, deliveryJson(row)]),
  )
  const items = page.flatMap((row): TimelineItem[] => {
    const at = isoTime(row.at)
    const event = eventOf.get(row.id)
    const delivery = messageOf.get(row.id)
    if (row.type === 'event') return event ? [{ type: 'event', at, event }] : []
    if (row.type === 'message') {
      return delivery ? [{ type: 'message', at, delivery }] : []
    }
    return row.source
      ? [{ type: 'unsubscribe', at, medium: row.id, source: row.source }]
      : []
  })
  const last = page.at(-1)
  return {
    items,
    next_before:
      results.length > perPage && last
        ? `${last.at}.${last.type}.${last.id}`
        : null,
  }
}

/** Refuses a medium no channel kind declares. */
export function checkMedium(medium: string): void {
  if (listMediums().includes(medium)) return
  throw invalid(
    'medium',
    `The medium must be one of: ${listMediums().join(', ')}.`,
  )
}

/** Turns one medium off (`unsubscribed`) or on again for a person, as the switch on the person's page does. */
export async function setSubscription(
  env: Bindings,
  productId: string,
  actor: Actor,
  { userId, medium }: { userId: string; medium: string },
  action: 'unsubscribed' | 'resubscribed',
): Promise<void> {
  checkMedium(medium)
  const now = Date.now()
  const recipient = { productId, medium, userId }
  await getDb(env).batch([
    action === 'unsubscribed'
      ? suppress(
          env,
          recipient,
          actor.type === 'agent' ? 'api' : 'dashboard',
          now,
        )
      : unsuppress(env, recipient),
    recordChange(env, {
      productId,
      actor,
      action,
      target: 'user',
      userId,
      details: { medium },
      now,
    }),
  ])
}

/** Removes the person's profile, events and deliveries, like `DELETE /v1/users/:user_id`. */
export function deletePerson(
  env: Bindings,
  productId: string,
  actor: Actor,
  userId: string,
) {
  return deleteUser(env, productId, userId, actor)
}
