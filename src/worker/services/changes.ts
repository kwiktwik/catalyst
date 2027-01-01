import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import {
  type actorTypes,
  type changeActions,
  changes,
  type changeTargets,
} from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { parseObject } from '../rule-check'
import { Refusal, timeCursor } from './refusal'

/**
 * Who changed what, and when (docs/CHANGES.md). Every write a person makes on
 * a screen, or an agent with a tool, leaves one row here, in the same
 * batch as the write itself.
 */

/** Who is writing: the account of the session, or the agent key. */
export type Actor = {
  type: (typeof actorTypes)[number]
  id: string
  /** The name of the agent key that asked, when a person approved it (`approvals.ts`). */
  askedBy?: string
}

export type ChangeAction = (typeof changeActions)[number]
export type ChangeTarget = (typeof changeTargets)[number]

/** What a row may say about the write. Never a value: the message, a setting or a key. */
export type ChangeDetails = {
  /** The name the rule, flow, channel, key or product has after the write. */
  name?: string
  /** Which parts were edited, like `message`. */
  fields?: string[]
  medium?: string
  /** What a person then does not get any more, when it is not everything. */
  reach?: 'marketing'
  /** How many of its messages are transactional, when it is turned on or published. */
  transactional?: number
  /** Of the list of sensitive values: the names that were put on it or taken off. */
  added?: string[]
  removed?: string[]
  /** For how many days the product keeps its events and messages from then on. */
  event_days?: number
  message_days?: number
  /** Of a merge: the user id that became part of this person. Deleting them clears it. */
  merged_user_id?: string
  /** Of a product that is offered or moved to another account: the emails of the two. */
  from?: string
  to?: string
  /** The agent that asked for what this person approved. */
  asked_by?: string
}

type Change = {
  productId: string
  actor: Actor
  action: ChangeAction
  target: ChangeTarget
  /** Left out for a user. */
  targetId?: string
  userId?: string
  details?: ChangeDetails
  now: number
}

/** The write before it in the batch changed a row. */
const wrote = sql`changes() > 0`

/**
 * The statement that adds the row. Put it right after the write in one
 * `batch`: a write that changed nothing leaves no row, and neither is ever
 * stored without the other. `when` replaces that condition.
 */
export function recordChange(
  env: Bindings,
  { productId, actor, now, ...change }: Change,
  when: SQL = wrote,
) {
  const details = {
    ...change.details,
    ...(actor.askedBy === undefined ? {} : { asked_by: actor.askedBy }),
  }
  // Every column, in the order of the schema.
  return getDb(env)
    .insert(changes)
    .select(sql`
    SELECT ${`chg_${crypto.randomUUID()}`}, ${productId}, ${actor.type}, ${actor.id},
      ${change.action}, ${change.target}, ${change.targetId ?? null}, ${change.userId ?? null},
      ${Object.keys(details).length > 0 ? JSON.stringify(details) : null}, ${now}
    WHERE ${when}`)
}

/** Who made a change. `name` is the account's email or the agent key's name. */
export type ChangedBy = { type: Actor['type']; name: string }

export type LastChange = { by: ChangedBy; at: string }

type ActorRow = {
  actor_type: Actor['type']
  email: string | null
  key_name: string | null
}

const actorColumns = `c.actor_type, a.email, k.name AS key_name`
const actorJoins = `LEFT JOIN accounts a ON c.actor_type = 'person' AND a.id = c.actor_id
  LEFT JOIN agent_keys k ON c.actor_type = 'agent' AND k.id = c.actor_id`

function changedBy(row: ActorRow): ChangedBy {
  return row.actor_type === 'agent'
    ? { type: 'agent', name: row.key_name ?? 'An agent' }
    : { type: 'person', name: row.email ?? 'Someone' }
}

/** The last change of each of these rules, flows or channels. One with none in the log is left out. */
export async function lastChanges(
  env: Bindings,
  productId: string,
  targetIds: string[],
): Promise<Map<string, LastChange>> {
  if (targetIds.length === 0) return new Map()
  const { results } = await env.DB.prepare(
    `SELECT c.target_id, c.created_at, ${actorColumns}
     FROM json_each(?2) t
     JOIN changes c ON c.rowid = (
       SELECT max(rowid) FROM changes WHERE product_id = ?1 AND target_id = t.value
     )
     ${actorJoins}`,
  )
    .bind(productId, JSON.stringify(targetIds))
    .all<ActorRow & { target_id: string; created_at: number }>()
  return new Map(
    results.map((row) => [
      row.target_id,
      { by: changedBy(row), at: isoTime(row.created_at) },
    ]),
  )
}

/** An edit may carry the revision it was made from (`revision` in the body). */
export const revisionField = z
  .number({ error: 'Send the revision as a whole number.' })
  .int({ error: 'Send the revision as a whole number.' })
  .optional()

/** The same, in the address of a `DELETE`. */
export const revisionQuery = z.object({
  revision: z
    .string()
    .regex(/^\d{1,15}$/)
    .optional(),
})

/** What `409 changed` says besides its sentence: the revision to send next, and who changed it when. */
export type ChangedSince = {
  revision: number
  changed_at: string
  /** `null` when the log does not have it: the change is older than the log keeps. */
  changed_by: ChangedBy | null
}

/** The refusal of an edit made from an older revision than the stored one. */
export async function changedRefusal(
  env: Bindings,
  what: 'rule' | 'channel' | 'flow',
  row: { id: string; productId: string; revision: number; updatedAt: number },
): Promise<Refusal> {
  const last = (await lastChanges(env, row.productId, [row.id])).get(row.id)
  const changed: ChangedSince = {
    revision: row.revision,
    changed_at: last?.at ?? isoTime(row.updatedAt),
    changed_by: last?.by ?? null,
  }
  return new Refusal(
    409,
    'changed',
    `${changed.changed_by?.name ?? 'Someone'} changed this ${what} at ${changed.changed_at}, after you read it. Read it again before you change it.`,
    changed,
  )
}

export const changeFilters = z.object({ before: z.string().optional() })

/** The log, newest first, 50 a page. */
export async function listChanges(
  env: Bindings,
  productId: string,
  query: z.output<typeof changeFilters>,
) {
  const before = timeCursor(query.before)
  const perPage = limits.changesPerPage
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.action, c.target_type, c.target_id, c.user_id, c.details, c.created_at, ${actorColumns}
     FROM changes c ${actorJoins}
     WHERE c.product_id = ?1 AND (?2 IS NULL OR (c.created_at, c.id) < (?2, ?3))
     ORDER BY c.created_at DESC, c.id DESC LIMIT ?4`,
  )
    .bind(productId, before?.[0] ?? null, before?.[1] ?? null, perPage + 1)
    .all<
      ActorRow & {
        id: string
        action: ChangeAction
        target_type: ChangeTarget
        target_id: string | null
        user_id: string | null
        details: string | null
        created_at: number
      }
    >()
  const page = results.slice(0, perPage)
  const last = page.at(-1)
  return {
    changes: page.map((row) => ({
      id: row.id,
      by: changedBy(row),
      action: row.action,
      target: row.target_type,
      target_id: row.target_id,
      /** `null` once that user was deleted. */
      user_id: row.user_id,
      details: parseObject(row.details) as ChangeDetails,
      at: isoTime(row.created_at),
    })),
    next_before:
      results.length > perPage && last ? `${last.created_at}.${last.id}` : null,
  }
}
