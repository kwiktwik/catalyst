import { Hono } from 'hono'
import type { AppEnv } from '../http'
import {
  approvalPage,
  approve,
  listWaiting,
  reject,
} from '../services/approvals'
import { onlyPerson, ownProduct } from './own-product'

const personOnly = onlyPerson('approve or reject this')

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
