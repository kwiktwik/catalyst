import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { newWriteKey } from '../auth/write-keys'
import { sha256Hex } from '../crypto'
import { getDb } from '../db/client'
import { writeKeyScopes, writeKeys } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { type Actor, recordChange } from './changes'
import { notFound, Refusal } from './refusal'

/** The write keys of `/v1`, for `/api` and `/mcp`. Only a person creates one. */

export const newWriteKeyBody = z.object({
  name: z
    .string({ error: 'Enter a name for the key.' })
    .trim()
    .min(limits.writeKeyName.min, { error: 'Enter a name for the key.' })
    .max(limits.writeKeyName.max, {
      error: `Use a name of at most ${limits.writeKeyName.max} characters.`,
    }),
  /** `ingest`: the key can not delete or resubscribe a person. */
  scope: z
    .enum(writeKeyScopes, { error: 'Choose what the key may do.' })
    .default('full'),
})

type WriteKeyRow = typeof writeKeys.$inferSelect

function keyJson(row: WriteKeyRow) {
  return {
    id: row.id,
    name: row.name,
    last4: row.last4,
    scope: row.scope,
    created_at: isoTime(row.createdAt),
    revoked_at: isoTime(row.revokedAt),
  }
}

/** Newest first, revoked ones too. */
export async function listWriteKeys(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select()
    .from(writeKeys)
    .where(eq(writeKeys.productId, productId))
    .orderBy(desc(writeKeys.createdAt))
  return rows.map(keyJson)
}

/** `secret` is the only time the key leaves the Worker. D1 keeps its hash and last 4 characters. */
export async function createWriteKey(
  env: Bindings,
  productId: string,
  actor: Actor,
  { name, scope }: z.output<typeof newWriteKeyBody>,
) {
  const secret = newWriteKey()
  const now = Date.now()
  const row: WriteKeyRow = {
    id: `key_${crypto.randomUUID()}`,
    productId,
    name,
    keyHash: await sha256Hex(secret),
    last4: secret.slice(-4),
    createdAt: now,
    revokedAt: null,
    scope,
  }
  const db = getDb(env)
  const [inserted] = await db.batch([
    // One statement, so two creates at once cannot pass the limit together.
    // Every column, in the order of the schema.
    db.insert(writeKeys).select(sql`
      SELECT ${row.id}, ${productId}, ${name}, ${row.keyHash}, ${row.last4}, ${now}, NULL, ${scope}
      WHERE (
        SELECT count(*) FROM write_keys
        WHERE product_id = ${productId} AND revoked_at IS NULL
      ) < ${limits.activeWriteKeysPerProduct}`),
    recordChange(env, {
      productId,
      actor,
      action: 'created',
      target: 'write_key',
      targetId: row.id,
      details: { name },
      now,
    }),
  ])
  if (inserted.meta.changes === 0) {
    throw new Refusal(
      409,
      'key_limit',
      `A product can have ${limits.activeWriteKeysPerProduct} active keys. Revoke one before you create another.`,
    )
  }
  return { key: keyJson(row), secret }
}

/** A second revoke changes nothing. */
export async function revokeWriteKey(
  env: Bindings,
  productId: string,
  actor: Actor,
  keyId: string,
) {
  const db = getDb(env)
  const where = and(eq(writeKeys.id, keyId), eq(writeKeys.productId, productId))
  const [row] = await db.select().from(writeKeys).where(where)
  if (!row) throw notFound('There is no key with this id.')
  if (row.revokedAt !== null) return keyJson(row)
  const now = Date.now()
  await db.batch([
    db
      .update(writeKeys)
      .set({ revokedAt: now })
      .where(and(where, isNull(writeKeys.revokedAt))),
    recordChange(env, {
      productId,
      actor,
      action: 'revoked',
      target: 'write_key',
      targetId: keyId,
      details: { name: row.name },
      now,
    }),
  ])
  return keyJson({ ...row, revokedAt: now })
}
