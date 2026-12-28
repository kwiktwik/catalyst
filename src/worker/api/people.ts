import { Hono } from 'hono'
import { z } from 'zod'
import { type AppEnv, jsonBody } from '../http'
import { limits } from '../limits'
import { mergePeople, previewMerge } from '../services/merge-people'
import {
  listPeople,
  peopleFilters,
  readTimeline,
  timelineFilters,
} from '../services/people'
import { actorOf, ownProduct } from './own-product'
import { filters } from './query'

const into = z
  .string({ error: 'Enter the other user id.' })
  .min(limits.userId.min, { error: 'Enter the other user id.' })
  .max(limits.userId.max, {
    error: `A user id has at most ${limits.userId.max} characters.`,
  })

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
  /** What a merge of this user into `into_user_id` would move, end and drop. It changes nothing. */
  .get(
    '/users/:userId/merge',
    ownProduct,
    filters(z.object({ into_user_id: z.string().max(limits.userId.max) })),
    async (c) =>
      c.json(
        await previewMerge(c.env, c.var.productId, {
          from: c.req.param('userId'),
          into: c.req.valid('query').into_user_id,
        }),
      ),
  )
  /** Merges this user into `into_user_id`, for good (docs/MERGE.md). */
  .post(
    '/users/:userId/merge',
    ownProduct,
    jsonBody(z.object({ into_user_id: into })),
    async (c) =>
      c.json(
        await mergePeople(c.env, c.var.productId, actorOf(c), {
          from: c.req.param('userId'),
          into: c.req.valid('json').into_user_id,
        }),
      ),
  )
