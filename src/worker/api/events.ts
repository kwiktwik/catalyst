import type { Context } from 'hono'
import { Hono } from 'hono'
import { listMediums } from '../channels'
import { type AppEnv, apiError } from '../http'
import { eventFilters, listEventNames, listEvents } from '../services/events'
import { latestEventsOf, readPerson } from '../services/people'
import { suppress, unsuppress } from '../suppressions'
import { deleteUser } from '../user-data'
import { ownProduct } from './own-product'
import { filters } from './query'

function unknownMedium(c: Context<AppEnv>) {
  return apiError(
    c,
    400,
    'invalid_medium',
    `The medium must be one of: ${listMediums().join(', ')}.`,
  )
}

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
    const deleted = await deleteUser(
      c.env,
      c.var.productId,
      c.req.param('userId'),
    )
    return c.json({ ok: true as const, deleted })
  })
  .post('/users/:userId/suppressions/:medium', ownProduct, async (c) => {
    const { userId, medium } = c.req.param()
    if (!listMediums().includes(medium)) return unknownMedium(c)
    await suppress(
      c.env,
      { productId: c.var.productId, medium, userId },
      'dashboard',
      Date.now(),
    )
    return c.json({ ok: true as const })
  })
  .delete('/users/:userId/suppressions/:medium', ownProduct, async (c) => {
    const { userId, medium } = c.req.param()
    if (!listMediums().includes(medium)) return unknownMedium(c)
    await unsuppress(c.env, { productId: c.var.productId, medium, userId })
    return c.json({ ok: true as const })
  })
