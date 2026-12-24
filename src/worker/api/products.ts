import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import { type AppEnv, isoTime, jsonBody } from '../http'
import { limits, retention } from '../limits'
import { readLastPrune } from '../pipeline/prune'
import { previewsOn } from '../preview'
import { recordChange } from '../services/changes'
import {
  createWriteKey,
  listWriteKeys,
  newWriteKeyBody,
  revokeWriteKey,
} from '../services/write-keys'
import { actorOf, ownProduct, productNotFound } from './own-product'

const productBody = z.object({
  name: z
    .string({ error: 'Enter a name.' })
    .trim()
    .min(limits.productName.min, { error: 'Enter a name.' })
    .max(limits.productName.max, {
      error: `Use a name of at most ${limits.productName.max} characters.`,
    }),
})

type ProductRow = typeof products.$inferSelect

function productJson(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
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
    await getDb(c.env).batch([
      getDb(c.env).insert(products).values(row),
      recordChange(c.env, {
        productId: row.id,
        actor: actorOf(c),
        action: 'created',
        target: 'product',
        targetId: row.id,
        details: { name: row.name },
        now,
      }),
    ])
    return c.json({ product: productJson(row) }, 201)
  })
  .get('/:id', ownProduct, async (c) => {
    const [row] = await getDb(c.env)
      .select()
      .from(products)
      .where(eq(products.id, c.var.productId))
    if (!row) return productNotFound(c)
    return c.json({ product: productJson(row), preview: previewsOn(c.env) })
  })
  .patch('/:id', ownProduct, jsonBody(productBody), async (c) => {
    const { name } = c.req.valid('json')
    const { productId } = c.var
    const now = Date.now()
    const db = getDb(c.env)
    const [, [row]] = await db.batch([
      recordChange(
        c.env,
        {
          productId,
          actor: actorOf(c),
          action: 'edited',
          target: 'product',
          targetId: productId,
          details: { name, fields: ['name'] },
          now,
        },
        // Asked before the name is written: the same one again is no change.
        sql`EXISTS (SELECT 1 FROM products WHERE id = ${productId} AND name <> ${name})`,
      ),
      db
        .update(products)
        .set({ name, updatedAt: now })
        .where(eq(products.id, productId))
        .returning(),
    ])
    if (!row) return productNotFound(c)
    return c.json({ product: productJson(row) })
  })
  /**
   * Sets `deleted_at`. From here every `/api` route of the product answers
   * `404` and its keys `401`; its events are dropped and its waiting deliveries
   * end `skipped: rule_off`. The next prune removes the rows.
   */
  .delete('/:id', ownProduct, async (c) => {
    const { productId } = c.var
    const now = Date.now()
    const db = getDb(c.env)
    await db.batch([
      db
        .update(products)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(products.id, productId), isNull(products.deletedAt))),
      recordChange(c.env, {
        productId,
        actor: actorOf(c),
        action: 'deleted',
        target: 'product',
        targetId: productId,
        now,
      }),
    ])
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
  .get('/:id/keys', ownProduct, async (c) =>
    c.json({ keys: await listWriteKeys(c.env, c.var.productId) }),
  )
  .post('/:id/keys', ownProduct, jsonBody(newWriteKeyBody), async (c) =>
    c.json(
      await createWriteKey(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.valid('json'),
      ),
      201,
    ),
  )
  .delete('/:id/keys/:keyId', ownProduct, async (c) =>
    c.json({
      key: await revokeWriteKey(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.param('keyId'),
      ),
    }),
  )
