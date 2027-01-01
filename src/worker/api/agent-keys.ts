import { Hono } from 'hono'
import { type AppEnv, jsonBody } from '../http'
import { forgetGrant, signInFor } from '../oauth/server'
import {
  createAgentKey,
  listAgentKeys,
  newAgentKeyBody,
  revokeAgentKey,
  signedInBy,
} from '../services/agent-keys'
import { actorOf, ownProduct } from './own-product'

/** `/api/products/:id/agent-keys`: who may use `/mcp`. Only a person's session makes or revokes a key. */
export const agentKeyRoutes = new Hono<AppEnv>()
  .get('/agent-keys', ownProduct, async (c) =>
    c.json({
      keys: await listAgentKeys(c.env, c.var.productId),
      /** An agent can sign in with the browser here: it needs the address of `/mcp` only. */
      sign_in: signInFor(c.env, c.req.url) !== null,
    }),
  )
  .post('/agent-keys', ownProduct, jsonBody(newAgentKeyBody), async (c) =>
    c.json(
      await createAgentKey(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.valid('json'),
      ),
      201,
    ),
  )
  /** The agent is refused on its next call. A second revoke changes nothing. */
  .delete('/agent-keys/:agentKeyId', ownProduct, async (c) => {
    const id = c.req.param('agentKeyId')
    const key = await revokeAgentKey(c.env, c.var.productId, actorOf(c), id)
    // It signed in: its tokens go too.
    if (key.last4 === null) {
      c.executionCtx.waitUntil(
        signedInBy(c.env, c.var.productId, id).then((accountId) =>
          forgetGrant(c.env, c.req.url, accountId ?? c.var.account.id, id),
        ),
      )
    }
    return c.json({ key })
  })
