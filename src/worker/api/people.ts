import { and, desc, eq, inArray, lt, or, type SQL, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { validator } from 'hono/validator'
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
import { type AppEnv, apiError, isoTime } from '../http'
import { limits } from '../limits'
import { deliveryJson, joinedSelect } from './deliveries'
import { eventsJson } from './events'
import { ownProduct } from './own-product'

/** `/api/products/:id/users` and one user's timeline: what the People screens read. */

const listQuery = z.object({
  before: z.string().optional(),
  search: z.string().max(limits.channelFieldChars).optional(),
})

const timelineQuery = z.object({ before: z.string().optional() })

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

/** `<ms>.<rest>`, like the other lists. */
function decodeCursor(raw: string): [number, string] | null {
  const match = /^(\d{1,16})\.(.+)$/s.exec(raw)
  if (!match?.[1] || !match[2]) return null
  return [Number(match[1]), match[2]]
}

function invalidBefore(c: Parameters<typeof apiError>[0]) {
  return apiError(
    c,
    400,
    'invalid_before',
    'The "before" cursor is not one this list gave out. Load the list again.',
  )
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
      event: Awaited<ReturnType<typeof eventsJson>>[number]
    }
  | { type: 'message'; at: string; delivery: ReturnType<typeof deliveryJson> }
  | {
      type: 'unsubscribe'
      at: string
      medium: string
      source: SuppressionSource
    }

export const peopleRoutes = new Hono<AppEnv>()
  /**
   * Last updated first, 50 a page. `search` keeps the users whose id starts
   * with it, and those with exactly that address in a trait a channel kind sends to.
   */
  .get(
    '/users',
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
      const productId = c.var.productId
      const search = query.search?.trim() ?? ''
      const before = query.before == null ? null : decodeCursor(query.before)
      if (query.before != null && before == null) return invalidBefore(c)

      const kinds = addressKinds()
      const where: SQL[] = [eq(profiles.productId, productId)]
      if (search !== '') {
        const found = await Promise.all(
          kinds
            .filter((adapter) => addressSpelling(adapter, search) !== null)
            .map((adapter) =>
              usersWithAddress(c.env, productId, adapter, search),
            ),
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
      const rows = await getDb(c.env)
        .select()
        .from(profiles)
        .where(and(...where))
        .orderBy(desc(profiles.updatedAt), desc(profiles.userId))
        .limit(perPage + 1)
      const page = rows.slice(0, perPage)
      const last = page.at(-1)
      return c.json({
        users: page.map((row) => ({
          user_id: row.userId,
          traits: JSON.parse(row.traits) as Record<string, unknown>,
          created_at: isoTime(row.createdAt),
          updated_at: isoTime(row.updatedAt),
        })),
        /** The traits `search` also matches exactly: `email`, `phone`. */
        address_traits: kinds.flatMap(
          (adapter) => adapter.recipientTrait ?? [],
        ),
        next_before:
          rows.length > perPage && last
            ? `${last.updatedAt}.${last.userId}`
            : null,
      })
    },
  )
  /** One user's events, messages and unsubscribes together, newest first, 50 a page. */
  .get(
    '/users/:userId/timeline',
    ownProduct,
    validator('query', (value, c) => {
      const parsed = timelineQuery.safeParse(value)
      if (!parsed.success) {
        return apiError(c, 400, 'invalid_query', 'The filters are not valid.')
      }
      return parsed.data
    }),
    async (c) => {
      const productId = c.var.productId
      const userId = c.req.param('userId')
      const { before } = c.req.valid('query')
      // `<ms>.<type>.<id>`: at the same time a message comes above its event.
      const cursor =
        before == null
          ? null
          : /^(\d{1,16})\.(event|message|unsubscribe)\.(.+)$/s.exec(before)
      if (before != null && cursor == null) return invalidBefore(c)
      const perPage = limits.timelinePerPage
      const { results } = await c.env.DB.prepare(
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
        getDb(c.env)
          .select()
          .from(events)
          .where(
            and(
              eq(events.productId, productId),
              inArray(events.eventId, idsOf('event')),
            ),
          )
          .then((rows) => eventsJson(c.env, productId, rows)),
        joinedSelect(c.env).where(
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
        if (row.type === 'event')
          return event ? [{ type: 'event', at, event }] : []
        if (row.type === 'message') {
          return delivery ? [{ type: 'message', at, delivery }] : []
        }
        return row.source
          ? [{ type: 'unsubscribe', at, medium: row.id, source: row.source }]
          : []
      })
      const last = page.at(-1)
      return c.json({
        items,
        next_before:
          results.length > perPage && last
            ? `${last.at}.${last.type}.${last.id}`
            : null,
      })
    },
  )
