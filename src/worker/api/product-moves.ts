import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { type AppEnv, apiError, jsonBody } from '../http'
import {
  acceptMove,
  cancelMove,
  declineMove,
  listOffers,
  moveBody,
  readMove,
  startMove,
} from '../services/product-moves'
import { ownProduct } from './own-product'

/** The answer says whether an email has an account, so nobody may ask it for a whole list. */
const startLimit = createMiddleware<AppEnv>(async (c, next) => {
  const { success } = await c.env.AUTH_LIMITER.limit({
    key: `move:${c.var.account.id}`,
  })
  if (success) return next()
  c.header('Retry-After', '60')
  return apiError(
    c,
    429,
    'rate_limited',
    'Too many attempts. Wait a minute and try again.',
  )
})

/** `/api/products/:id/move`: the owner's side. `app.ts` refuses a request with a key before this. */
export const productMoveRoutes = new Hono<AppEnv>()
  .get('/move', ownProduct, async (c) =>
    c.json({ move: await readMove(c.env, c.var.productId, Date.now()) }),
  )
  .post('/move', ownProduct, startLimit, jsonBody(moveBody), async (c) =>
    c.json(
      {
        move: await startMove(
          c.env,
          c.var.productId,
          c.var.account,
          c.req.valid('json'),
          Date.now(),
        ),
      },
      201,
    ),
  )
  .delete('/move', ownProduct, async (c) => {
    await cancelMove(c.env, c.var.productId, c.var.account, Date.now())
    return c.json({ ok: true as const })
  })

/** `/api/moves`: the side of the account a product is offered to. */
export const moveRoutes = new Hono<AppEnv>()
  .get('/', async (c) =>
    c.json({ moves: await listOffers(c.env, c.var.account.id, Date.now()) }),
  )
  .post('/:moveId/accept', async (c) =>
    c.json(
      await acceptMove(c.env, c.var.account, c.req.param('moveId'), Date.now()),
    ),
  )
  .post('/:moveId/decline', async (c) => {
    await declineMove(c.env, c.var.account, c.req.param('moveId'), Date.now())
    return c.json({ ok: true as const })
  })
