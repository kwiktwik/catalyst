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

type CachedKey = { productId: string; until: number }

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
): Promise<string | null> {
  const cached = cache.get(keyHash)
  if (cached && cached.until > now) return cached.productId
  cache.delete(keyHash)

  const [row] = await getDb(env)
    .select({ productId: writeKeys.productId })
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
  cache.set(keyHash, {
    productId: row.productId,
    until: now + limits.writeKeyCacheMs,
  })
  return row.productId
}

/**
 * The write-key check of every `/v1` route: `Authorization: Bearer ck_…`.
 * Sets `productId`; answers `401 invalid_key` otherwise.
 */
export const requireWriteKey = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  const key = match?.[1]
  if (key && keyPattern.test(key)) {
    const productId = await productForKey(
      c.env,
      await sha256Hex(key),
      Date.now(),
    )
    if (productId) {
      c.set('productId', productId)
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
