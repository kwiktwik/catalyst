import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import { type AppEnv, isoTime, jsonBody } from '../http'
import { readLastPrune } from '../pipeline/prune'
import { previewsOn } from '../preview'
import { recordChange } from '../services/changes'
import {
  listMessageCaps,
  messageCapBody,
  removeMessageCap,
  setMessageCap,
} from '../services/message-caps'
import {
  messageEventsBody,
  readMessageEvents,
  removeMessageEvents,
  setMessageEvents,
} from '../services/message-events'
import { createProduct, productBody, productJson } from '../services/products'
import {
  daysBody,
  daysQuery,
  readRetention,
  removedBy,
  setRetention,
} from '../services/retention'
import {
  readSensitiveKeys,
  sensitiveKeysBody,
  setSensitiveKeys,
} from '../services/sensitive-keys'
import {
  createWriteKey,
  listWriteKeys,
  newWriteKeyBody,
  revokeWriteKey,
} from '../services/write-keys'
import { actorOf, ownProduct, productNotFound } from './own-product'
import { filters } from './query'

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
    const row = await createProduct(c.env, actorOf(c), c.req.valid('json').name)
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
    const [{ event_days, message_days }, last] = await Promise.all([
      readRetention(c.env, c.var.productId),
      readLastPrune(c.env),
    ])
    return c.json({
      retention: { event_days, delivery_days: message_days },
      last_prune: last && { ran_at: isoTime(last.ranAt) },
    })
  })
  /** How long this product keeps its rows, its own days or the deployment's, and what a person may choose. */
  .get('/:id/retention', ownProduct, async (c) =>
    c.json(await readRetention(c.env, c.var.productId)),
  )
  /** How many rows the next nightly prune would remove with these days. It changes nothing. */
  .get('/:id/retention/removes', ownProduct, filters(daysQuery), async (c) =>
    c.json(await removedBy(c.env, c.var.productId, c.req.valid('query'))),
  )
  /** Saves the days, with the `removes` the person saw: with another number now it is refused. */
  .put('/:id/retention', ownProduct, jsonBody(daysBody), async (c) =>
    c.json(
      await setRetention(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.valid('json'),
      ),
    ),
  )
  .get('/:id/sensitive-keys', ownProduct, async (c) =>
    c.json({ keys: await readSensitiveKeys(c.env, c.var.productId) }),
  )
  .put(
    '/:id/sensitive-keys',
    ownProduct,
    jsonBody(sensitiveKeysBody),
    async (c) =>
      c.json({
        keys: await setSensitiveKeys(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.valid('json'),
        ),
      }),
  )
  .get('/:id/message-events', ownProduct, async (c) =>
    c.json({ message_events: await readMessageEvents(c.env, c.var.productId) }),
  )
  .put(
    '/:id/message-events',
    ownProduct,
    jsonBody(messageEventsBody),
    async (c) =>
      c.json({
        message_events: await setMessageEvents(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.valid('json'),
        ),
      }),
  )
  .delete('/:id/message-events', ownProduct, async (c) => {
    await removeMessageEvents(c.env, c.var.productId, actorOf(c))
    return c.json({ ok: true as const })
  })
  .get('/:id/message-caps', ownProduct, async (c) =>
    c.json({ message_caps: await listMessageCaps(c.env, c.var.productId) }),
  )
  .put(
    '/:id/message-caps/:medium',
    ownProduct,
    jsonBody(messageCapBody),
    async (c) =>
      c.json({
        message_caps: await setMessageCap(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.param('medium'),
          c.req.valid('json'),
        ),
      }),
  )
  .delete('/:id/message-caps/:medium', ownProduct, async (c) =>
    c.json({
      message_caps: await removeMessageCap(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.param('medium'),
      ),
    }),
  )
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
