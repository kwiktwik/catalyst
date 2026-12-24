import { Hono } from 'hono'
import type { AppEnv } from '../http'
import {
  listPeople,
  peopleFilters,
  readTimeline,
  timelineFilters,
} from '../services/people'
import { ownProduct } from './own-product'
import { filters } from './query'

/** `/api/products/:id/users` and one user's timeline: what the People screens read. */
export const peopleRoutes = new Hono<AppEnv>()
  /**
   * Last updated first, 50 a page. `search` keeps the users whose id starts
   * with it, and those with exactly that address in a trait a channel kind sends to.
   */
  .get('/users', ownProduct, filters(peopleFilters), async (c) =>
    c.json(await listPeople(c.env, c.var.productId, c.req.valid('query'))),
  )
  /** One user's events, messages and unsubscribes together, newest first, 50 a page. */
  .get(
    '/users/:userId/timeline',
    ownProduct,
    filters(timelineFilters),
    async (c) =>
      c.json(
        await readTimeline(
          c.env,
          c.var.productId,
          c.req.param('userId'),
          c.req.valid('query').before,
        ),
      ),
  )
