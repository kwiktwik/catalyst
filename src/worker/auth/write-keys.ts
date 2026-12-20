import { and, eq, isNull } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { randomBytes, sha256Hex, toBase64Url } from '../crypto'
import { getDb } from '../db/client'
import { products, writeKeys } from '../db/schema'
import type { Bindings } from '../env'
import { type AppEnv, apiError } from '../http'
import { limits } from '../limits'

/** `ck_` plus 32 random bytes in base64url (43 characters). */
const keyPattern = /^ck_[A-Za-z0-9_-]{43}$/

export function newWriteKey(): string {
  return `ck_${toBase64Url(randomBytes(32))}`
}

type LiveKey = { keyId: string; productId: string }
type CachedKey = LiveKey & { until: number }

/**
 * Live keys this isolate has seen, by hash. An entry lives at most
 * `writeKeyCacheMs`, so a revoked key stops working within a minute.
 */
const cache = new Map<string, CachedKey>()
const cacheMaxEntries = 10_000

async function productForKey(
  env: Bindings,
  keyHash: string,
  now: number,
): Promise<LiveKey | null> {
  const cached = cache.get(keyHash)
  if (cached && cached.until > now) {
    return { keyId: cached.keyId, productId: cached.productId }
  }
  cache.delete(keyHash)

  const [row] = await getDb(env)
    .select({ keyId: writeKeys.id, productId: writeKeys.productId })
    .from(writeKeys)
    .innerJoin(products, eq(products.id, writeKeys.productId))
    .where(
      and(
        eq(writeKeys.keyHash, keyHash),
        isNull(writeKeys.revokedAt),
        isNull(products.deletedAt),
      ),
    )
    .limit(1)
  if (!row) return null

  if (cache.size >= cacheMaxEntries) cache.clear()
  cache.set(keyHash, { ...row, until: now + limits.writeKeyCacheMs })
  return row
}

/**
 * The write-key check of every `/v1` route: `Authorization: Bearer ck_…`.
 * Sets `productId` and `writeKeyId`; answers `401 invalid_key` otherwise.
 */
export const requireWriteKey = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  const key = match?.[1]
  if (key && keyPattern.test(key)) {
    const live = await productForKey(c.env, await sha256Hex(key), Date.now())
    if (live) {
      c.set('productId', live.productId)
      c.set('writeKeyId', live.keyId)
      return next()
    }
  }
  return apiError(
    c,
    401,
    'invalid_key',
    'Send a live write key of this product as "Authorization: Bearer ck_…".',
  )
})
