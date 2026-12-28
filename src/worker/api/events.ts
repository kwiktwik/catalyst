import { Hono } from 'hono'
import type { AppEnv } from '../http'
import { eventFilters, listEventNames, listEvents } from '../services/events'
import {
  allowBounced,
  deletePerson,
  latestEventsOf,
  reachQuery,
  readPerson,
  setSubscription,
} from '../services/people'
import { actorOf, ownProduct } from './own-product'
import { filters } from './query'

/** `/api/products/:id/…`: what the events consumer stored, and each user's unsubscribes. */
export const eventRoutes = new Hono<AppEnv>()
  /** Newest first by `received_at`, 50 a page; `next_before` fetches the next page. `event_id` finds one event (the Messages screen links to it). */
  .get('/events', ownProduct, filters(eventFilters), async (c) =>
    c.json(await listEvents(c.env, c.var.productId, c.req.valid('query'))),
  )
  /** Each event name once, with the first and last time one was received. */
  .get('/event-names', ownProduct, async (c) =>
    c.json({ event_names: await listEventNames(c.env, c.var.productId) }),
  )
  /** A user's traits, latest 50 events and unsubscribes. An unknown user is `profile: null` and no events, not an error. */
  .get('/users/:userId', ownProduct, async (c) => {
    const userId = c.req.param('userId')
    const [person, events] = await Promise.all([
      readPerson(c.env, c.var.productId, userId),
      latestEventsOf(c.env, c.var.productId, userId),
    ])
    return c.json({ ...person, events })
  })
  /** Removes the user's profile, events and deliveries, like `DELETE /v1/users/:user_id`. */
  .delete('/users/:userId', ownProduct, async (c) => {
    const deleted = await deletePerson(
      c.env,
      c.var.productId,
      actorOf(c),
      c.req.param('userId'),
    )
    return c.json({ ok: true as const, deleted })
  })
  /** `reach=marketing` leaves transactional messages; without it nothing goes out any more. */
  .post(
    '/users/:userId/suppressions/:medium',
    ownProduct,
    filters(reachQuery),
    async (c) => {
      await setSubscription(
        c.env,
        c.var.productId,
        actorOf(c),
        { ...c.req.param(), ...c.req.valid('query') },
        'unsubscribed',
      )
      return c.json({ ok: true as const })
    },
  )
  /** Allows the address the person has now again, after it bounced for good. */
  .delete('/users/:userId/bounces/:medium', ownProduct, async (c) => {
    await allowBounced(c.env, c.var.productId, actorOf(c), c.req.param())
    return c.json({ ok: true as const })
  })
  .delete('/users/:userId/suppressions/:medium', ownProduct, async (c) => {
    await setSubscription(
      c.env,
      c.var.productId,
      actorOf(c),
      c.req.param(),
      'resubscribed',
    )
    return c.json({ ok: true as const })
  })
