import { and, asc, desc, eq, lt, or, type SQL } from 'drizzle-orm'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { validator } from 'hono/validator'
import { z } from 'zod'
import { listMediums } from '../channels'
import { getDb } from '../db/client'
import { eventNames, events, profiles } from '../db/schema'
import { type AppEnv, apiError, isoTime } from '../http'
import { limits } from '../limits'
import { listSuppressions, suppress, unsuppress } from '../suppressions'
import { deleteUser } from '../user-data'
import { ownProduct } from './own-product'

type EventRow = typeof events.$inferSelect

function parseObject(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw)
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function eventJson(row: EventRow) {
  return {
    event_id: row.eventId,
    name: row.name,
    user_id: row.userId,
    occurred_at: isoTime(row.occurredAt),
    received_at: isoTime(row.receivedAt),
    properties: parseObject(row.properties),
  }
}

/**
 * Where the next page starts: the last row's `received_at` and `event_id`,
 * as `<received_at ms>.<event_id>`. The number has no dot, so the first one splits.
 */
function encodeCursor(row: EventRow): string {
  return `${row.receivedAt}.${row.eventId}`
}

function decodeCursor(raw: string): [number, string] | null {
  const match = /^(\d{1,16})\.(.+)$/s.exec(raw)
  if (!match?.[1] || !match[2]) return null
  return [Number(match[1]), match[2]]
}

const listQuery = z.object({
  before: z.string().optional(),
  name: z.string().max(limits.eventName.max).optional(),
  user_id: z.string().max(limits.userId.max).optional(),
  event_id: z.string().max(limits.eventId.max).optional(),
})

const eventsPerPage = 50

function unknownMedium(c: Context<AppEnv>) {
  return apiError(
    c,
    400,
    'invalid_medium',
    `The medium must be one of: ${listMediums().join(', ')}.`,
  )
}

/** `/api/products/:id/…`: what the events consumer stored, and each user's unsubscribes. */
export const eventRoutes = new Hono<AppEnv>()
  /** Newest first by `received_at`, 50 a page; `next_before` fetches the next page. `event_id` finds one event (the Activity screen links to it). */
  .get(
    '/events',
    ownProduct,
    validator('query', (value, c) => {
      const parsed = listQuery.safeParse(value)
      if (!parsed.success) {
        return apiError(c, 400, 'invalid_query', 'The filters are not valid.')
      }
      return parsed.data
    }),
    async (c) => {
      const query = c.req.valid('query')
      const name = query.name || null
      const userId = query.user_id || null
      const eventId = query.event_id || null
      const before = query.before == null ? null : decodeCursor(query.before)
      if (query.before != null && before == null) {
        return apiError(
          c,
          400,
          'invalid_before',
          'The "before" cursor is not one this list gave out. Load the list again.',
        )
      }
      const where: SQL[] = [eq(events.productId, c.var.productId)]
      if (name) where.push(eq(events.name, name))
      if (userId) where.push(eq(events.userId, userId))
      if (eventId) where.push(eq(events.eventId, eventId))
      if (before) {
        const [receivedAt, eventId] = before
        const older = or(
          lt(events.receivedAt, receivedAt),
          and(eq(events.receivedAt, receivedAt), lt(events.eventId, eventId)),
        )
        if (older) where.push(older)
      }
      const rows = await getDb(c.env)
        .select()
        .from(events)
        .where(and(...where))
        .orderBy(desc(events.receivedAt), desc(events.eventId))
        .limit(eventsPerPage + 1)
      const page = rows.slice(0, eventsPerPage)
      const last = page.at(-1)
      return c.json({
        events: page.map(eventJson),
        next_before:
          rows.length > eventsPerPage && last ? encodeCursor(last) : null,
      })
    },
  )
  /** Each event name once, with the first and last time one was received. */
  .get('/event-names', ownProduct, async (c) => {
    const rows = await getDb(c.env)
      .select()
      .from(eventNames)
      .where(eq(eventNames.productId, c.var.productId))
      .orderBy(asc(eventNames.name))
    return c.json({
      event_names: rows.map((row) => ({
        name: row.name,
        first_seen_at: isoTime(row.firstSeenAt),
        last_seen_at: isoTime(row.lastSeenAt),
      })),
    })
  })
  /** A user's traits, latest 50 events and unsubscribes. An unknown user is `profile: null` and no events, not an error. */
  .get('/users/:userId', ownProduct, async (c) => {
    const userId = c.req.param('userId')
    const db = getDb(c.env)
    const [profile] = await db
      .select()
      .from(profiles)
      .where(
        and(
          eq(profiles.productId, c.var.productId),
          eq(profiles.userId, userId),
        ),
      )
      .limit(1)
    const [rows, unsubscribed] = await Promise.all([
      db
        .select()
        .from(events)
        .where(
          and(eq(events.productId, c.var.productId), eq(events.userId, userId)),
        )
        .orderBy(desc(events.receivedAt), desc(events.eventId))
        .limit(eventsPerPage),
      listSuppressions(c.env, c.var.productId, userId),
    ])
    return c.json({
      user_id: userId,
      profile: profile
        ? {
            traits: parseObject(profile.traits),
            created_at: isoTime(profile.createdAt),
            updated_at: isoTime(profile.updatedAt),
          }
        : null,
      events: rows.map(eventJson),
      /** The mediums a person has an address on: one switch each. */
      mediums: listMediums({ perUser: true }),
      unsubscribed: unsubscribed.map((row) => ({
        medium: row.medium,
        source: row.source,
        created_at: isoTime(row.createdAt),
      })),
    })
  })
  /** Removes the user's profile, events and deliveries, like `DELETE /v1/users/:user_id`. */
  .delete('/users/:userId', ownProduct, async (c) => {
    const deleted = await deleteUser(
      c.env,
      c.var.productId,
      c.req.param('userId'),
    )
    return c.json({ ok: true as const, deleted })
  })
  .post('/users/:userId/suppressions/:medium', ownProduct, async (c) => {
    const { userId, medium } = c.req.param()
    if (!listMediums().includes(medium)) return unknownMedium(c)
    await suppress(
      c.env,
      { productId: c.var.productId, medium, userId },
      'dashboard',
      Date.now(),
    )
    return c.json({ ok: true as const })
  })
  .delete('/users/:userId/suppressions/:medium', ownProduct, async (c) => {
    const { userId, medium } = c.req.param()
    if (!listMediums().includes(medium)) return unknownMedium(c)
    await unsuppress(c.env, { productId: c.var.productId, medium, userId })
    return c.json({ ok: true as const })
  })
