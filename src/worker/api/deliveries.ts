import { and, desc, eq, gte, lt, or, type SQL } from 'drizzle-orm'
import { Hono } from 'hono'
import { validator } from 'hono/validator'
import { z } from 'zod'
import { getChannel } from '../channels'
import { getDb } from '../db/client'
import {
  channels,
  deliveries,
  deliveryStatuses,
  events,
  rules,
} from '../db/schema'
import { deliverySteps } from '../explain'
import { type AppEnv, apiError, isoTime } from '../http'
import { limits } from '../limits'
import { ownProduct } from './own-product'

/** `/api/products/:id/deliveries…`: what the Messages screen reads. Read only. */

type DeliveryRow = typeof deliveries.$inferSelect

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (raw == null) return null
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

type Joined = {
  delivery: DeliveryRow
  ruleName: string | null
  ruleDeletedAt: number | null
  channelName: string | null
  channelKind: string | null
  channelDeletedAt: number | null
}

export function deliveryJson(row: Joined) {
  const d = row.delivery
  const kind = row.channelKind ? getChannel(row.channelKind) : null
  return {
    id: d.id,
    rule_id: d.ruleId,
    /** Also for a deleted rule. `null` only if the row is gone. */
    rule_name: row.ruleName,
    rule_deleted: row.ruleName === null || row.ruleDeletedAt !== null,
    event_id: d.eventId,
    user_id: d.userId,
    channel_id: d.channelId,
    channel_name: row.channelName,
    channel_removed: row.channelName === null || row.channelDeletedAt !== null,
    channel_kind_label: kind?.label ?? row.channelKind,
    status: d.status,
    reason: d.reason,
    attempts: d.attempts,
    to_address: d.toAddress,
    rendered: parseObject(d.rendered),
    provider_message_id: d.providerMessageId,
    last_error: d.lastError,
    due_at: isoTime(d.dueAt),
    sent_at: isoTime(d.sentAt),
    /** From the provider's callback; `null` until it reports one. */
    delivered_at: isoTime(d.deliveredAt),
    read_at: isoTime(d.readAt),
    created_at: isoTime(d.createdAt),
    updated_at: isoTime(d.updatedAt),
  }
}

/** `<created_at ms>.<id>`, like the Events list. */
function encodeCursor(row: DeliveryRow): string {
  return `${row.createdAt}.${row.id}`
}

function decodeCursor(raw: string): [number, string] | null {
  const match = /^(\d{1,16})\.(.+)$/s.exec(raw)
  if (!match?.[1] || !match[2]) return null
  return [Number(match[1]), match[2]]
}

const listQuery = z.object({
  before: z.string().optional(),
  status: z.enum(deliveryStatuses).or(z.literal('')).optional(),
  rule_id: z.string().max(200).optional(),
  user_id: z.string().max(limits.userId.max).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
})

export function joinedSelect(c: Parameters<typeof getDb>[0]) {
  return getDb(c)
    .select({
      delivery: deliveries,
      ruleName: rules.name,
      ruleDeletedAt: rules.deletedAt,
      channelName: channels.name,
      channelKind: channels.kind,
      channelDeletedAt: channels.deletedAt,
    })
    .from(deliveries)
    .leftJoin(rules, eq(rules.id, deliveries.ruleId))
    .leftJoin(channels, eq(channels.id, deliveries.channelId))
}

export const deliveryRoutes = new Hono<AppEnv>()
  /** Newest first by `created_at` (then id), 50 a page. Filters `status`, `rule_id`, `user_id` (exact), and `from` (included) and `to` (not included) on `created_at`. */
  .get(
    '/deliveries',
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
      const before = query.before == null ? null : decodeCursor(query.before)
      if (query.before != null && before == null) {
        return apiError(
          c,
          400,
          'invalid_before',
          'The "before" cursor is not one this list gave out. Load the list again.',
        )
      }
      const where: SQL[] = [eq(deliveries.productId, c.var.productId)]
      if (query.status) where.push(eq(deliveries.status, query.status))
      if (query.rule_id) where.push(eq(deliveries.ruleId, query.rule_id))
      if (query.user_id) where.push(eq(deliveries.userId, query.user_id))
      if (query.from) {
        where.push(gte(deliveries.createdAt, Date.parse(query.from)))
      }
      if (query.to) where.push(lt(deliveries.createdAt, Date.parse(query.to)))
      if (before) {
        const [createdAt, id] = before
        const older = or(
          lt(deliveries.createdAt, createdAt),
          and(eq(deliveries.createdAt, createdAt), lt(deliveries.id, id)),
        )
        if (older) where.push(older)
      }
      const perPage = limits.deliveriesPerPage
      const rows = await joinedSelect(c.env)
        .where(and(...where))
        .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
        .limit(perPage + 1)
      const page = rows.slice(0, perPage)
      const last = page.at(-1)
      return c.json({
        deliveries: page.map(deliveryJson),
        next_before:
          rows.length > perPage && last ? encodeCursor(last.delivery) : null,
      })
    },
  )
  /** One delivery, and `steps`: what happened to it, oldest first. */
  .get('/deliveries/:deliveryId', ownProduct, async (c) => {
    const [row] = await joinedSelect(c.env)
      .where(
        and(
          eq(deliveries.id, c.req.param('deliveryId')),
          eq(deliveries.productId, c.var.productId),
        ),
      )
      .limit(1)
    if (!row) {
      return apiError(c, 404, 'not_found', 'There is no delivery with this id.')
    }
    const [event] = await getDb(c.env)
      .select({ name: events.name, receivedAt: events.receivedAt })
      .from(events)
      .where(
        and(
          eq(events.productId, c.var.productId),
          eq(events.eventId, row.delivery.eventId),
        ),
      )
      .limit(1)
    const delivery = deliveryJson(row)
    return c.json({
      delivery,
      steps: deliverySteps(
        delivery,
        event
          ? { name: event.name, received_at: isoTime(event.receivedAt) }
          : null,
      ),
    })
  })
