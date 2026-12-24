import { Hono } from 'hono'
import type { AppEnv } from '../http'
import { changeFilters, listChanges } from '../services/changes'
import { ownProduct } from './own-product'
import { filters } from './query'

/** `/api/products/:id/changes`: who changed what, newest first, 50 a page. Read only. */
export const changeRoutes = new Hono<AppEnv>().get(
  '/changes',
  ownProduct,
  filters(changeFilters),
  async (c) =>
    c.json(await listChanges(c.env, c.var.productId, c.req.valid('query'))),
)
