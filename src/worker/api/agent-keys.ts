import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { newAgentKey } from '../auth/agent-keys'
import { sha256Hex } from '../crypto'
import { getDb } from '../db/client'
import { agentKeys } from '../db/schema'
import { type AppEnv, apiError, isoTime, jsonBody } from '../http'
import { limits } from '../limits'
import { ownProduct } from './own-product'

const keyBody = z.object({
  name: z
    .string({ error: 'Enter a name for the key.' })
    .trim()
    .min(limits.agentKeyName.min, { error: 'Enter a name for the key.' })
    .max(limits.agentKeyName.max, {
      error: `Use a name of at most ${limits.agentKeyName.max} characters.`,
    }),
  /** Build keys come with the tools that change things. Until then there is nothing they could do more. */
  access: z.literal('read', { error: 'An agent key can only read for now.' }),
})

type AgentKeyRow = typeof agentKeys.$inferSelect

function agentKeyJson(row: AgentKeyRow) {
  return {
    id: row.id,
    name: row.name,
    last4: row.last4,
    access: row.access,
    created_at: isoTime(row.createdAt),
    /** To the minute. `null` until the first call. */
    last_used_at: isoTime(row.lastUsedAt),
    revoked_at: isoTime(row.revokedAt),
  }
}

/** `/api/products/:id/agent-keys`: the keys of `/mcp`. Only a person's session makes or revokes one. */
export const agentKeyRoutes = new Hono<AppEnv>()
  .get('/agent-keys', ownProduct, async (c) => {
    const rows = await getDb(c.env)
      .select()
      .from(agentKeys)
      .where(eq(agentKeys.productId, c.var.productId))
      .orderBy(desc(agentKeys.createdAt))
    return c.json({ keys: rows.map(agentKeyJson) })
  })
  .post('/agent-keys', ownProduct, jsonBody(keyBody), async (c) => {
    const secret = newAgentKey()
    const { name, access } = c.req.valid('json')
    const row: AgentKeyRow = {
      id: `agk_${crypto.randomUUID()}`,
      productId: c.var.productId,
      name,
      keyHash: await sha256Hex(secret),
      last4: secret.slice(-4),
      access,
      createdAt: Date.now(),
      lastUsedAt: null,
      revokedAt: null,
    }
    // One statement, so two creates at once cannot pass the limit together.
    const result = await getDb(c.env).run(sql`
      INSERT INTO agent_keys (id, product_id, name, key_hash, last4, access, created_at)
      SELECT ${row.id}, ${row.productId}, ${row.name}, ${row.keyHash}, ${row.last4}, ${row.access}, ${row.createdAt}
      WHERE (
        SELECT count(*) FROM agent_keys
        WHERE product_id = ${row.productId} AND revoked_at IS NULL
      ) < ${limits.activeAgentKeysPerProduct}
    `)
    if (result.meta.changes === 0) {
      return apiError(
        c,
        409,
        'key_limit',
        `A product can have ${limits.activeAgentKeysPerProduct} active agent keys. Revoke one before you create another.`,
      )
    }
    // The only time the key leaves the Worker. D1 keeps its hash and last 4 characters.
    return c.json({ key: agentKeyJson(row), secret }, 201)
  })
  /** The key stops on its next call. A second revoke changes nothing. */
  .delete('/agent-keys/:agentKeyId', ownProduct, async (c) => {
    const db = getDb(c.env)
    const where = and(
      eq(agentKeys.id, c.req.param('agentKeyId')),
      eq(agentKeys.productId, c.var.productId),
    )
    await db
      .update(agentKeys)
      .set({ revokedAt: Date.now() })
      .where(and(where, isNull(agentKeys.revokedAt)))
    const [row] = await db.select().from(agentKeys).where(where)
    if (!row) {
      return apiError(
        c,
        404,
        'not_found',
        'There is no agent key with this id.',
      )
    }
    return c.json({ key: agentKeyJson(row) })
  })
