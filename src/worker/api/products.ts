import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { newWriteKey } from '../auth/write-keys'
import { sha256Hex } from '../crypto'
import { getDb } from '../db/client'
import { products, writeKeys } from '../db/schema'
import { type AppEnv, apiError, isoTime, jsonBody } from '../http'
import { limits, retention } from '../limits'
import { readLastPrune } from '../pipeline/prune'
import { ownProduct, productNotFound } from './own-product'

const productBody = z.object({
  name: z
    .string({ error: 'Enter a name.' })
    .trim()
    .min(limits.productName.min, { error: 'Enter a name.' })
    .max(limits.productName.max, {
      error: `Use a name of at most ${limits.productName.max} characters.`,
    }),
})

const keyBody = z.object({
  name: z
    .string({ error: 'Enter a name for the key.' })
    .trim()
    .min(limits.writeKeyName.min, { error: 'Enter a name for the key.' })
    .max(limits.writeKeyName.max, {
      error: `Use a name of at most ${limits.writeKeyName.max} characters.`,
    }),
})

type ProductRow = typeof products.$inferSelect
type WriteKeyRow = typeof writeKeys.$inferSelect

function productJson(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
  }
}

function keyJson(row: WriteKeyRow) {
  return {
    id: row.id,
    name: row.name,
    last4: row.last4,
    created_at: isoTime(row.createdAt),
    revoked_at: isoTime(row.revokedAt),
  }
}

export const productRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const rows = await getDb(c.env)
      .select()
      .from(products)
      .where(
        and(
          eq(products.accountId, c.var.account.id),
          isNull(products.deletedAt),
        ),
      )
      .orderBy(desc(products.createdAt))
    return c.json({ products: rows.map(productJson) })
  })
  .post('/', jsonBody(productBody), async (c) => {
    const now = Date.now()
    const row: ProductRow = {
      id: `prod_${crypto.randomUUID()}`,
      accountId: c.var.account.id,
      name: c.req.valid('json').name,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    await getDb(c.env).insert(products).values(row)
    return c.json({ product: productJson(row) }, 201)
  })
  .get('/:id', ownProduct, async (c) => {
    const [row] = await getDb(c.env)
      .select()
      .from(products)
      .where(eq(products.id, c.var.productId))
    if (!row) return productNotFound(c)
    return c.json({ product: productJson(row) })
  })
  .patch('/:id', ownProduct, jsonBody(productBody), async (c) => {
    const [row] = await getDb(c.env)
      .update(products)
      .set({ name: c.req.valid('json').name, updatedAt: Date.now() })
      .where(eq(products.id, c.var.productId))
      .returning()
    if (!row) return productNotFound(c)
    return c.json({ product: productJson(row) })
  })
  /**
   * Sets `deleted_at`. From here every `/api` route of the product answers
   * `404` and its keys `401`; its events are dropped and its waiting deliveries
   * end `skipped: rule_off`. The next prune removes the rows.
   */
  .delete('/:id', ownProduct, async (c) => {
    const now = Date.now()
    await getDb(c.env)
      .update(products)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(products.id, c.var.productId), isNull(products.deletedAt)))
    return c.json({ ok: true as const })
  })
  /**
   * What the Settings screen shows besides the name. The prune's counts cover
   * every product of the deployment, so only its time leaves the Worker.
   */
  .get('/:id/settings', ownProduct, async (c) => {
    const { eventDays, deliveryDays } = retention(c.env)
    const last = await readLastPrune(c.env)
    return c.json({
      retention: { event_days: eventDays, delivery_days: deliveryDays },
      last_prune: last && { ran_at: isoTime(last.ranAt) },
    })
  })
  .get('/:id/keys', ownProduct, async (c) => {
    const rows = await getDb(c.env)
      .select()
      .from(writeKeys)
      .where(eq(writeKeys.productId, c.var.productId))
      .orderBy(desc(writeKeys.createdAt))
    return c.json({ keys: rows.map(keyJson) })
  })
  .post('/:id/keys', ownProduct, jsonBody(keyBody), async (c) => {
    const secret = newWriteKey()
    const row: WriteKeyRow = {
      id: `key_${crypto.randomUUID()}`,
      productId: c.var.productId,
      name: c.req.valid('json').name,
      keyHash: await sha256Hex(secret),
      last4: secret.slice(-4),
      createdAt: Date.now(),
      revokedAt: null,
    }
    // One statement, so two creates at once cannot pass the limit together.
    const result = await getDb(c.env).run(sql`
      INSERT INTO write_keys (id, product_id, name, key_hash, last4, created_at, revoked_at)
      SELECT ${row.id}, ${row.productId}, ${row.name}, ${row.keyHash}, ${row.last4}, ${row.createdAt}, NULL
      WHERE (
        SELECT count(*) FROM write_keys
        WHERE product_id = ${row.productId} AND revoked_at IS NULL
      ) < ${limits.activeWriteKeysPerProduct}
    `)
    if (result.meta.changes === 0) {
      return apiError(
        c,
        409,
        'key_limit',
        `A product can have ${limits.activeWriteKeysPerProduct} active keys. Revoke one before you create another.`,
      )
    }
    // The only time the key leaves the Worker. D1 keeps its hash and last 4 characters.
    return c.json({ key: keyJson(row), secret }, 201)
  })
  .delete('/:id/keys/:keyId', ownProduct, async (c) => {
    const db = getDb(c.env)
    const where = and(
      eq(writeKeys.id, c.req.param('keyId')),
      eq(writeKeys.productId, c.var.productId),
    )
    await db
      .update(writeKeys)
      .set({ revokedAt: Date.now() })
      .where(and(where, isNull(writeKeys.revokedAt)))
    const [row] = await db.select().from(writeKeys).where(where)
    if (!row) {
      return apiError(c, 404, 'not_found', 'There is no key with this id.')
    }
    return c.json({ key: keyJson(row) })
  })
