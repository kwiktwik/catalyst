import { and, eq, isNull } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { randomBytes, sha256Hex, toBase64Url } from '../crypto'
import { getDb } from '../db/client'
import { agentKeys, products } from '../db/schema'
import type { Bindings } from '../env'
import { type AppEnv, apiError } from '../http'
import { limits } from '../limits'

/** `ca_` plus 32 random bytes in base64url (43 characters). */
const keyPattern = /^ca_[A-Za-z0-9_-]{43}$/

export function newAgentKey(): string {
  return `ca_${toBase64Url(randomBytes(32))}`
}

/** Read from D1 on every call, so a revoked key stops on the next one. */
async function findLiveKey(env: Bindings, key: string) {
  const [row] = await getDb(env)
    .select({
      keyId: agentKeys.id,
      productId: agentKeys.productId,
      access: agentKeys.access,
      lastUsedAt: agentKeys.lastUsedAt,
    })
    .from(agentKeys)
    .innerJoin(products, eq(products.id, agentKeys.productId))
    .where(
      and(
        eq(agentKeys.keyHash, await sha256Hex(key)),
        isNull(agentKeys.revokedAt),
        isNull(products.deletedAt),
      ),
    )
    .limit(1)
  return row ?? null
}

/** "Last used" is for a person to read, so a failed write never fails the call. */
async function markUsed(
  env: Bindings,
  keyId: string,
  now: number,
): Promise<void> {
  try {
    await getDb(env)
      .update(agentKeys)
      .set({ lastUsedAt: now })
      .where(eq(agentKeys.id, keyId))
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'agent_key_mark_failed',
        key: keyId,
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
}

/**
 * The check of `/mcp`: `Authorization: Bearer ca_…`, and nothing else. A
 * session cookie or a write key gets `401`. Sets `productId`, `agentKeyId` and
 * `agentAccess`.
 */
export const requireAgentKey = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  const key = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1]
  const live =
    key && keyPattern.test(key) ? await findLiveKey(c.env, key) : null
  if (!live) {
    c.header('WWW-Authenticate', 'Bearer')
    return apiError(
      c,
      401,
      'invalid_key',
      'Send a live agent key of this product as "Authorization: Bearer ca_…". A person makes one on the Agents screen.',
    )
  }
  const now = Date.now()
  if (now - (live.lastUsedAt ?? 0) >= limits.agentKeySeenEveryMs) {
    c.executionCtx.waitUntil(markUsed(c.env, live.keyId, now))
  }
  c.set('productId', live.productId)
  c.set('agentKeyId', live.keyId)
  c.set('agentAccess', live.access)
  return next()
})
