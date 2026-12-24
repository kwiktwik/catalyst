import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getChannel } from '../channels'
import { getDb } from '../db/client'
import { channels, events, rules } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { type Condition, storedConditions } from '../pipeline/match'
import { fillMessage, parseObject } from '../rule-check'
import { findChannel } from './channels'
import { notFound, Refusal } from './refusal'

/** Reading rules, for `/api` and `/mcp`; `rule-writes.ts` changes them. */

export type RuleRow = typeof rules.$inferSelect

export function conditionsOf(raw: string): Condition[] {
  try {
    const parsed = storedConditions.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

export function ruleJson(
  row: RuleRow,
  channel: { name: string; kind: string } | null,
) {
  return {
    id: row.id,
    name: row.name,
    event_name: row.eventName,
    conditions: conditionsOf(row.conditions),
    wait_seconds: row.waitSeconds,
    unless_event: row.unlessEvent,
    channel_id: row.channelId,
    /** `null` when the channel was removed. */
    channel: channel ? { name: channel.name, kind: channel.kind } : null,
    message: parseObject(row.message),
    enabled: row.enabled,
    /** When Test was last run on the rule as it is now; `null` after an edit. */
    tested_at: isoTime(row.testedAt),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
    /** Send it back with an edit, to be told when someone else was faster. */
    revision: row.revision,
  }
}

export type RuleJson = ReturnType<typeof ruleJson>

/** Oldest first; deleted rules left out. */
export async function listRules(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select({
      rule: rules,
      channelName: channels.name,
      channelKind: channels.kind,
    })
    .from(rules)
    .leftJoin(
      channels,
      and(eq(channels.id, rules.channelId), isNull(channels.deletedAt)),
    )
    .where(and(eq(rules.productId, productId), isNull(rules.deletedAt)))
    .orderBy(asc(rules.createdAt))
  return rows.map((row) =>
    ruleJson(
      row.rule,
      row.channelName != null && row.channelKind != null
        ? { name: row.channelName, kind: row.channelKind }
        : null,
    ),
  )
}

export async function findRule(
  env: Bindings,
  productId: string,
  ruleId: string,
): Promise<RuleRow | null> {
  const [row] = await getDb(env)
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.id, ruleId),
        eq(rules.productId, productId),
        isNull(rules.deletedAt),
      ),
    )
    .limit(1)
  return row ?? null
}

/** The rule as `/api` returns it, with its channel's name read now. */
export async function withChannel(
  env: Bindings,
  productId: string,
  row: RuleRow,
) {
  const channel = await findChannel(env, productId, row.channelId)
  return ruleJson(
    row,
    channel ? { name: channel.name, kind: channel.kind } : null,
  )
}

export async function readRule(
  env: Bindings,
  productId: string,
  ruleId: string,
) {
  const row = await findRule(env, productId, ruleId)
  if (!row) throw notFound('There is no rule with this id.')
  return withChannel(env, productId, row)
}

export const previewBody = z.object({
  event_name: z.string({ error: 'Enter the event that starts the rule.' }),
  channel_id: z.string({ error: 'Choose a channel.' }),
  message: z.record(z.string(), z.unknown(), {
    error: 'Send the message as a JSON object.',
  }),
})

/**
 * A message rendered with the latest stored event of that name and its user's
 * profile now. `event: null` when there is none yet. It records nothing.
 */
export async function previewMessage(
  env: Bindings,
  productId: string,
  body: z.output<typeof previewBody>,
) {
  const channel = await findChannel(env, productId, body.channel_id)
  const adapter = channel ? getChannel(channel.kind) : null
  if (!adapter) {
    throw new Refusal(400, 'invalid_channel_id', 'Choose a channel.')
  }
  const [event] = await getDb(env)
    .select()
    .from(events)
    .where(
      and(
        eq(events.productId, productId),
        eq(events.name, body.event_name.trim()),
      ),
    )
    .orderBy(sql`${events.receivedAt} DESC`, sql`${events.eventId} DESC`)
    .limit(1)
  if (!event) return { event: null, user: null, fields: null }
  const { properties, traits, fields } = await fillMessage(
    env,
    productId,
    adapter,
    body.message,
    event,
  )
  return {
    event: {
      event_id: event.eventId,
      name: event.name,
      user_id: event.userId,
      occurred_at: isoTime(event.occurredAt),
      received_at: isoTime(event.receivedAt),
      properties,
    },
    user: { id: event.userId, traits },
    fields,
  }
}

/** Also for a deleted rule: its messages are still there. */
export async function ruleExists(
  env: Bindings,
  productId: string,
  ruleId: string,
): Promise<boolean> {
  const [row] = await getDb(env)
    .select({ id: rules.id })
    .from(rules)
    .where(and(eq(rules.id, ruleId), eq(rules.productId, productId)))
    .limit(1)
  return row !== undefined
}
