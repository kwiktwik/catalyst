import { desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { deliveries } from '../db/schema'
import { type AppEnv, apiError, isoTime } from '../http'
import { limits } from '../limits'
import { storeEvent } from '../pipeline/process-event'
import { productStatus } from '../status'
import { deliveryJson, joinedSelect } from './deliveries'
import { ownProduct } from './own-product'

/** What the sample says. A person who tries things out sees a name and a value they can use. */
const sample = {
  name: 'signed_up',
  userId: 'sample_user',
  properties: { plan: 'free' },
  traits: { first_name: 'Asha' },
}

/** `/api/products/:id/status`, which Home is drawn from, and the event Home can send by itself. */
export const statusRoutes = new Hono<AppEnv>()
  .get('/status', ownProduct, async (c) => {
    const [status, latest] = await Promise.all([
      productStatus(c.env, c.var.productId, Date.now()),
      joinedSelect(c.env)
        .where(eq(deliveries.productId, c.var.productId))
        .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
        .limit(limits.latestMessages),
    ])
    return c.json({ ...status, latest_messages: latest.map(deliveryJson) })
  })
  /**
   * Stores one event marked `sample`. It does not go on the queue, so no
   * consumer, also an older one after a rollback, matches it with a rule.
   */
  .post('/sample-event', ownProduct, async (c) => {
    const { can_send_sample: offered } = await productStatus(
      c.env,
      c.var.productId,
      Date.now(),
    )
    if (!offered) {
      return apiError(
        c,
        409,
        'rule_on',
        'A rule is on, so Catalyst takes only events from your app now.',
      )
    }
    const now = Date.now()
    const eventId = `sample:${crypto.randomUUID()}`
    await storeEvent(
      c.env,
      {
        type: 'event',
        product_id: c.var.productId,
        event_id: eventId,
        name: sample.name,
        user_id: sample.userId,
        occurred_at: now,
        received_at: now,
        properties: sample.properties,
        traits: sample.traits,
      },
      now,
      true,
    )
    return c.json(
      { event: { event_id: eventId, name: sample.name, at: isoTime(now) } },
      201,
    )
  })
