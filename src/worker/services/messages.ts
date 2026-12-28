import {
  and,
  desc,
  eq,
  getTableName,
  gte,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import { type ChannelAdapter, getChannel } from '../channels'
import { getDb } from '../db/client'
import {
  channels,
  deliveries,
  deliveryStatuses,
  events,
  flowRuns,
  flows,
  rules,
} from '../db/schema'
import type { Bindings } from '../env'
import { deliverySteps, type WaitsFor } from '../explain'
import { isoTime } from '../http'
import { limits } from '../limits'
import { hidden } from '../mask'
import { currentUserId } from '../merges'
import { isMessage } from '../pipeline/converted'
import { readSensitive, type Sensitive } from '../sensitive'
import { notFound, timeCursor } from './refusal'

/** Reading messages (rows of `deliveries`), for `/api` and `/mcp`. */

type DeliveryRow = typeof deliveries.$inferSelect

/** Not the rows that only keep a rule from using an event its flow used. */
const shown = sql.raw(`${getTableName(deliveries)}.${isMessage}`)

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
  flowName: string | null
  flowDeletedAt: number | null
  channelName: string | null
  channelKind: string | null
  channelDeletedAt: number | null
}

/** What a message shows: `rendered` was stored with dots for the sensitive values of then. */
export function deliveryJson(row: Joined, sensitive: Sensitive) {
  const d = row.delivery
  const kind = row.channelKind ? getChannel(row.channelKind) : null
  const [name, deletedAt] =
    d.flowRunId === null
      ? [row.ruleName, row.ruleDeletedAt]
      : [row.flowName, row.flowDeletedAt]
  return {
    id: d.id,
    /** What made it: the id of a rule, or of a flow, and then `flow_id` has it too. */
    rule_id: d.ruleId,
    /** Also for a deleted rule or flow. `null` only if the row is gone. */
    rule_name: name,
    rule_deleted: name === null || deletedAt !== null,
    /** `null` for a rule's message. */
    flow_id: d.flowRunId === null ? null : d.ruleId,
    flow_step_id: d.flowStepId,
    event_id: d.eventId,
    user_id: d.userId,
    channel_id: d.channelId,
    channel_name: row.channelName,
    channel_removed: row.channelName === null || row.channelDeletedAt !== null,
    channel_kind_label: kind?.label ?? row.channelKind,
    status: d.status,
    reason: d.reason,
    attempts: d.attempts,
    /** Slow retries planned so far, after a "not now for this person". `attempts` counts from the last one. */
    not_now: d.notNow,
    to_address: shownAddress(d.toAddress, kind, sensitive),
    /** Only an unsubscribe from everything stops it. `false`: a marketing message. */
    transactional: d.transactional,
    rendered: parseObject(d.rendered),
    provider_message_id: d.providerMessageId,
    /** Which way the kind sent it, as a key and in words. `null` when its channel uses only one. */
    route: d.route,
    route_label: d.route === null ? null : (kind?.routes?.[d.route] ?? d.route),
    last_error: d.lastError,
    due_at: isoTime(d.dueAt),
    /** The end of the last time it was held for its allowed hours; while it is, also its `due_at`. */
    held_until: isoTime(d.heldUntil),
    /** Then `due_at` is `null`. `pace`: in the line of its channel. `pause`: its rule or flow is paused. */
    waits_for: waitsFor(d),
    sent_at: isoTime(d.sentAt),
    /** From the provider's callback; `null` until it reports one. */
    delivered_at: isoTime(d.deliveredAt),
    read_at: isoTime(d.readAt),
    /** The provider's last bounce, for good (`failed`) or only for now (`sent`). */
    bounced_at: isoTime(d.bouncedAt),
    complained_at: isoTime(d.complainedAt),
    created_at: isoTime(d.createdAt),
    updated_at: isoTime(d.updatedAt),
  }
}

/** An address is the trait its kind sends to, so it hides with that trait. */
function shownAddress(
  address: string | null,
  kind: ChannelAdapter | null,
  sensitive: Sensitive,
): string | null {
  if (address === null) return null
  const shows = kind?.recipientTrait
    ? sensitive.shows(`traits.${kind.recipientTrait}`)
    : // Of a kind that is gone nobody knows the trait.
      sensitive.keys.length === 0
  return shows ? address : hidden
}

function waitsFor(d: typeof deliveries.$inferSelect): WaitsFor | null {
  if (d.status !== 'scheduled') return null
  if (d.pausedFrom !== null) return 'pause'
  return d.pacedOn === null ? null : 'pace'
}

export type DeliveryJson = ReturnType<typeof deliveryJson>

export function joinedSelect(env: Bindings) {
  return (
    getDb(env)
      .select({
        delivery: deliveries,
        ruleName: rules.name,
        ruleDeletedAt: rules.deletedAt,
        flowName: flows.name,
        flowDeletedAt: flows.deletedAt,
        channelName: channels.name,
        channelKind: channels.kind,
        channelDeletedAt: channels.deletedAt,
      })
      .from(deliveries)
      .leftJoin(rules, eq(rules.id, deliveries.ruleId))
      // A flow's message holds the flow's id there; the two never have the same.
      .leftJoin(flows, eq(flows.id, deliveries.ruleId))
      .leftJoin(channels, eq(channels.id, deliveries.channelId))
  )
}

export const messageFilters = z.object({
  before: z.string().optional(),
  status: z.enum(deliveryStatuses).or(z.literal('')).optional(),
  /** The id of a rule or of a flow. */
  rule_id: z.string().max(200).optional(),
  user_id: z.string().max(limits.userId.max).optional(),
  transactional: z.enum(['true', 'false']).or(z.literal('')).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
})

/** Whether a rule or flow has this id. Also a deleted one: its messages are still there. */
export async function sourceExists(
  env: Bindings,
  productId: string,
  id: string,
): Promise<boolean> {
  const found = await env.DB.prepare(
    `SELECT 1 FROM rules WHERE id = ?1 AND product_id = ?2
     UNION ALL SELECT 1 FROM flows WHERE id = ?1 AND product_id = ?2 LIMIT 1`,
  )
    .bind(id, productId)
    .first()
  return found !== null
}

/** Newest first by `created_at` (then id), 50 a page. `from` is included and `to` is not. */
export async function listMessages(
  env: Bindings,
  productId: string,
  query: z.output<typeof messageFilters>,
) {
  const before = timeCursor(query.before)
  const where: SQL[] = [eq(deliveries.productId, productId), shown]
  if (query.status) where.push(eq(deliveries.status, query.status))
  if (query.rule_id) where.push(eq(deliveries.ruleId, query.rule_id))
  if (query.user_id) {
    const userId = await currentUserId(env, productId, query.user_id)
    where.push(eq(deliveries.userId, userId))
  }
  if (query.transactional) {
    where.push(eq(deliveries.transactional, query.transactional === 'true'))
  }
  // The `+` keeps SQLite off the index on `created_at`, which would read the
  // messages of everybody; it takes the user's and sorts those.
  const at = query.user_id
    ? sql<number>`+${deliveries.createdAt}`
    : sql<number>`${deliveries.createdAt}`
  if (query.from) where.push(gte(at, Date.parse(query.from)))
  if (query.to) where.push(lt(at, Date.parse(query.to)))
  if (before) {
    const [createdAt, id] = before
    const older = or(
      lt(at, createdAt),
      and(eq(at, createdAt), lt(deliveries.id, id)),
    )
    // SQLite starts at the cursor only with a bound outside the OR. Without it, it reads every newer message again.
    if (older) where.push(lte(at, createdAt), older)
  }
  const perPage = limits.deliveriesPerPage
  const [sensitive, rows] = await Promise.all([
    readSensitive(env, productId),
    joinedSelect(env)
      .where(and(...where))
      .orderBy(desc(at), desc(deliveries.id))
      .limit(perPage + 1),
  ])
  const page = rows.slice(0, perPage)
  const last = page.at(-1)?.delivery
  return {
    deliveries: page.map((row) => deliveryJson(row, sensitive)),
    next_before:
      rows.length > perPage && last ? `${last.createdAt}.${last.id}` : null,
  }
}

/** The latest messages of a product, for Home. */
export async function latestMessages(env: Bindings, productId: string) {
  const [sensitive, rows] = await Promise.all([
    readSensitive(env, productId),
    joinedSelect(env)
      .where(and(eq(deliveries.productId, productId), shown))
      .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
      .limit(limits.latestMessages),
  ])
  return rows.map((row) => deliveryJson(row, sensitive))
}

/** One message, and `steps`: what happened to it, oldest first. */
export async function readMessage(
  env: Bindings,
  productId: string,
  deliveryId: string,
) {
  const [row] = await joinedSelect(env)
    .where(
      and(
        eq(deliveries.id, deliveryId),
        eq(deliveries.productId, productId),
        shown,
      ),
    )
    .limit(1)
  if (!row) throw notFound('There is no delivery with this id.')
  const { eventId, flowRunId } = row.delivery
  const [sensitive, [event], [run]] = await Promise.all([
    readSensitive(env, productId),
    getDb(env)
      .select({ name: events.name, receivedAt: events.receivedAt })
      .from(events)
      .where(and(eq(events.productId, productId), eq(events.eventId, eventId)))
      .limit(1),
    flowRunId === null
      ? []
      : getDb(env)
          .select({ enteredAt: flowRuns.createdAt })
          .from(flowRuns)
          .where(eq(flowRuns.id, flowRunId))
          .limit(1),
  ])
  const delivery = deliveryJson(row, sensitive)
  return {
    delivery,
    steps: deliverySteps(
      delivery,
      event
        ? { name: event.name, received_at: isoTime(event.receivedAt) }
        : null,
      run ? isoTime(run.enteredAt) : null,
    ),
  }
}
