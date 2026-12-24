import { Hono } from 'hono'
import type { AppEnv } from '../http'
import { listMessages, messageFilters, readMessage } from '../services/messages'
import { ownProduct } from './own-product'
import { filters } from './query'

/** `/api/products/:id/deliveries…`: what the Messages screen reads. Read only. */
export const deliveryRoutes = new Hono<AppEnv>()
  /** Newest first, 50 a page. Filters `status`, `rule_id`, `user_id` (exact), and `from` (included) and `to` (not included) on `created_at`. */
  .get('/deliveries', ownProduct, filters(messageFilters), async (c) =>
    c.json(await listMessages(c.env, c.var.productId, c.req.valid('query'))),
  )
  /** One delivery, and `steps`: what happened to it, oldest first. */
  .get('/deliveries/:deliveryId', ownProduct, async (c) =>
    c.json(
      await readMessage(c.env, c.var.productId, c.req.param('deliveryId')),
    ),
  )
