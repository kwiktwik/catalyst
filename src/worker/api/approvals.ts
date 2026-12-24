import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { type AppEnv, apiError } from '../http'
import {
  approvalPage,
  approve,
  listWaiting,
  reject,
} from '../services/approvals'
import { ownProduct } from './own-product'

/**
 * Every `/api` route needs the person's session, and an agent key is none. A
 * request that carries a key as well is refused too: only a person decides.
 */
const personOnly = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.header('authorization') === undefined) return next()
  return apiError(
    c,
    403,
    'person_only',
    'Only a person can approve or reject this, in the browser where they are logged in. No key can.',
  )
})

/** `/api/products/:id/approvals…`: what agents asked for, and a person's yes or no (docs/MCP.md). */
export const approvalRoutes = new Hono<AppEnv>()
  /** Those that wait, newest first. */
  .get('/approvals', ownProduct, async (c) =>
    c.json({ approvals: await listWaiting(c.env, c.var.productId) }),
  )
  .get('/approvals/:approvalId', ownProduct, async (c) =>
    c.json(
      await approvalPage(c.env, c.var.productId, c.req.param('approvalId')),
    ),
  )
  /** Runs the stored action, once. */
  .post('/approvals/:approvalId/approve', personOnly, ownProduct, async (c) =>
    c.json({
      approval: await approve(
        c.env,
        c.var.productId,
        c.var.account.id,
        c.req.param('approvalId'),
      ),
    }),
  )
  .post('/approvals/:approvalId/reject', personOnly, ownProduct, async (c) =>
    c.json({
      approval: await reject(
        c.env,
        c.var.productId,
        c.var.account.id,
        c.req.param('approvalId'),
      ),
    }),
  )
