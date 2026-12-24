import { and, eq, isNull } from 'drizzle-orm'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import { type AppEnv, apiError } from '../http'
import type { Actor } from '../services/changes'

export function productNotFound(c: Parameters<typeof apiError>[0]) {
  return apiError(c, 404, 'not_found', 'There is no product with this id.')
}

/**
 * Every `/api/products/:id/…` route starts here: the product must belong to
 * the session's account and not be deleted, or the answer is `404`.
 */
export const ownProduct = createMiddleware<AppEnv>(async (c, next) => {
  const id = c.req.param('id') ?? ''
  const [row] = await getDb(c.env)
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.id, id),
        eq(products.accountId, c.var.account.id),
        isNull(products.deletedAt),
      ),
    )
    .limit(1)
  if (!row) return productNotFound(c)
  c.set('productId', row.id)
  return next()
})

/** Who writes through `/api`: the person of the session. */
export function actorOf(c: Context<AppEnv>): Actor {
  return { type: 'person', id: c.var.account.id }
}
