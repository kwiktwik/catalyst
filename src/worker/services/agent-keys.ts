import { and, desc, eq, isNull, ne, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { newAgentKey } from '../auth/agent-keys'
import { sha256Hex } from '../crypto'
import { getDb } from '../db/client'
import { type AgentAccess, agentAccess, agentKeys } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { type Actor, recordChange } from './changes'
import { notFound, Refusal } from './refusal'

/**
 * The agents of a product: one row of `agent_keys` each, whether a person made
 * a key for it or it signed in with the browser (docs/MCP.md). Only a person
 * makes or revokes one.
 */

export const newAgentKeyBody = z.object({
  name: z
    .string({ error: 'Enter a name for the key.' })
    .trim()
    .min(limits.agentKeyName.min, { error: 'Enter a name for the key.' })
    .max(limits.agentKeyName.max, {
      error: `Use a name of at most ${limits.agentKeyName.max} characters.`,
    }),
  access: z.enum(agentAccess, {
    error: 'Choose what the agent may do: read or build.',
  }),
})

type AgentKeyRow = typeof agentKeys.$inferSelect

function agentKeyJson(row: AgentKeyRow) {
  return {
    id: row.id,
    name: row.name,
    /** `null` for an agent that signed in: it has no key. */
    last4: row.clientId === null ? row.last4 : null,
    access: row.access,
    created_at: isoTime(row.createdAt),
    /** To the minute. `null` until the first call. */
    last_used_at: isoTime(row.lastUsedAt),
    revoked_at: isoTime(row.revokedAt),
    /** When a sign-in ends unless the agent comes back before. `null` for a key. */
    expires_at: isoTime(row.expiresAt),
  }
}

/** Newest first, revoked ones too. */
export async function listAgentKeys(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select()
    .from(agentKeys)
    .where(eq(agentKeys.productId, productId))
    .orderBy(desc(agentKeys.createdAt))
  return rows.map(agentKeyJson)
}

/** Not revoked, and a sign-in has not run out. */
export function isActive(now: number): SQL | undefined {
  return and(
    isNull(agentKeys.revokedAt),
    or(isNull(agentKeys.expiresAt), sql`${agentKeys.expiresAt} > ${now}`),
  )
}

const keyLimit = new Refusal(
  409,
  'key_limit',
  `A product can have ${limits.activeAgentKeysPerProduct} active agent keys. Revoke one before you create another.`,
)

/** The insert, only while the product is under its limit, and its row in the log. */
function insertStatements(env: Bindings, actor: Actor, row: AgentKeyRow) {
  return [
    // One statement, so two at once cannot pass the limit together. What the
    // same client had before is about to be revoked, so it does not count.
    // Every column, in the order of the schema.
    getDb(env)
      .insert(agentKeys)
      .select(sql`
      SELECT ${row.id}, ${row.productId}, ${row.name}, ${row.keyHash}, ${row.last4}, ${row.access}, ${row.createdAt}, NULL, NULL, ${row.clientId}, ${row.expiresAt}
      WHERE (
        SELECT count(*) FROM agent_keys
        WHERE product_id = ${row.productId} AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ${row.createdAt})
          AND (${row.clientId} IS NULL OR client_id IS NOT ${row.clientId})
      ) < ${limits.activeAgentKeysPerProduct}`),
    recordChange(env, {
      productId: row.productId,
      actor,
      action: 'created',
      target: 'agent_key',
      targetId: row.id,
      details: { name: row.name },
      now: row.createdAt,
    }),
  ] as const
}

/** Stops it on its next call, and its row in the log. */
function revokeStatements(
  env: Bindings,
  actor: Actor,
  row: Pick<AgentKeyRow, 'id' | 'productId' | 'name'>,
  now: number,
) {
  return [
    getDb(env)
      .update(agentKeys)
      .set({ revokedAt: now })
      .where(and(eq(agentKeys.id, row.id), isNull(agentKeys.revokedAt))),
    recordChange(env, {
      productId: row.productId,
      actor,
      action: 'revoked',
      target: 'agent_key',
      targetId: row.id,
      details: { name: row.name },
      now,
    }),
  ] as const
}

/** `secret` is the only time the key leaves the Worker. D1 keeps its hash and last 4 characters. */
export async function createAgentKey(
  env: Bindings,
  productId: string,
  actor: Actor,
  { name, access }: z.output<typeof newAgentKeyBody>,
) {
  const secret = newAgentKey()
  const row: AgentKeyRow = {
    id: `agk_${crypto.randomUUID()}`,
    productId,
    name,
    keyHash: await sha256Hex(secret),
    last4: secret.slice(-4),
    access,
    createdAt: Date.now(),
    lastUsedAt: null,
    revokedAt: null,
    clientId: null,
    expiresAt: null,
  }
  const [inserted] = await getDb(env).batch(insertStatements(env, actor, row))
  if (inserted.meta.changes === 0) throw keyLimit
  return { key: agentKeyJson(row), secret }
}

/** A second revoke changes nothing. */
export async function revokeAgentKey(
  env: Bindings,
  productId: string,
  actor: Actor,
  agentKeyId: string,
) {
  const db = getDb(env)
  const [row] = await db
    .select()
    .from(agentKeys)
    .where(
      and(eq(agentKeys.id, agentKeyId), eq(agentKeys.productId, productId)),
    )
  if (!row) throw notFound('There is no agent key with this id.')
  if (row.revokedAt !== null) return agentKeyJson(row)
  const now = Date.now()
  await db.batch(revokeStatements(env, actor, row, now))
  return agentKeyJson({ ...row, revokedAt: now })
}

/**
 * The account whose browser signed this agent in, which is not the owner once
 * the product moved. `null` when the log no longer has it: then its tokens run
 * out by themselves.
 */
export async function signedInBy(
  env: Bindings,
  productId: string,
  agentKeyId: string,
): Promise<string | null> {
  return env.DB.prepare(
    `SELECT actor_id FROM changes
     WHERE product_id = ?1 AND target_id = ?2 AND action = 'created' AND actor_type = 'person'`,
  )
    .bind(productId, agentKeyId)
    .first<string>('actor_id')
}

/** Whether another agent of this client still fits. A new sign-in takes the place of the client's last one. */
export async function hasRoomFor(
  env: Bindings,
  productId: string,
  clientId: string,
  now: number,
): Promise<boolean> {
  const active = await getDb(env).$count(
    agentKeys,
    and(
      eq(agentKeys.productId, productId),
      isActive(now),
      or(isNull(agentKeys.clientId), ne(agentKeys.clientId, clientId)),
    ),
  )
  return active < limits.activeAgentKeysPerProduct
}

/**
 * The row of an agent that signed in, in the place of what the same client had
 * on this product. `id` comes from its grant, so a second try adds nothing.
 */
export async function addSignedInAgent(
  env: Bindings,
  actor: Actor,
  agent: {
    id: string
    productId: string
    name: string
    access: AgentAccess
    clientId: string
  },
  now: number,
): Promise<void> {
  const db = getDb(env)
  const before = await db
    .select()
    .from(agentKeys)
    .where(
      and(
        eq(agentKeys.productId, agent.productId),
        eq(agentKeys.clientId, agent.clientId),
        isNull(agentKeys.revokedAt),
      ),
    )
  if (before.some((row) => row.id === agent.id)) return
  const inserts = insertStatements(env, actor, {
    ...agent,
    // No SHA-256 looks like this, so no key ever finds the row.
    keyHash: `signed-in:${agent.id}`,
    last4: '',
    createdAt: now,
    lastUsedAt: null,
    revokedAt: null,
    expiresAt: now + limits.agentSignInMs,
  })
  const [inserted] = await db.batch([
    ...inserts,
    ...before.flatMap((row) => revokeStatements(env, actor, row, now)),
  ])
  if (inserted.meta.changes === 0) throw keyLimit
}
