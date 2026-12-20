import { Hono } from 'hono'
import { requireWriteKey } from '../auth/write-keys'
import type { AppEnv } from '../http'

/** `/v1`: the customer's server, authenticated by a write key. track and identify are a later issue. */
export const ingestRoutes = new Hono<AppEnv>()
  .use(requireWriteKey)
  /** Lets a customer check a key. */
  .get('/ping', (c) =>
    c.json({ ok: true as const, product_id: c.var.productId }),
  )
