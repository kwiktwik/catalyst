import { and, eq, isNull, type SQL } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { randomBytes, sha256Hex, toBase64Url } from '../crypto'
import { getDb } from '../db/client'
import { agentKeys, products } from '../db/schema'
import type { Bindings } from '../env'
import { type AppEnv, apiError } from '../http'
import { limits } from '../limits'
import {
  agentOfToken,
  oauthPaths,
  type SignIn,
  signInFor,
} from '../oauth/server'
import { isActive } from '../services/agent-keys'

/** `ca_` plus 32 random bytes in base64url (43 characters). */
const keyPattern = /^ca_[A-Za-z0-9_-]{43}$/

export function newAgentKey(): string {
  return `ca_${toBase64Url(randomBytes(32))}`
}

/** Read from D1 on every call, so a revoked agent stops on the next one. */
async function findLive(env: Bindings, which: SQL) {
  const [row] = await getDb(env)
    .select({
      keyId: agentKeys.id,
      productId: agentKeys.productId,
      access: agentKeys.access,
      lastUsedAt: agentKeys.lastUsedAt,
      clientId: agentKeys.clientId,
    })
    .from(agentKeys)
    .innerJoin(products, eq(products.id, agentKeys.productId))
    .where(and(which, isActive(Date.now()), isNull(products.deletedAt)))
    .limit(1)
  return row ?? null
}

/** The agent of this key, or of this access token where agents can sign in. */
async function findAgent(
  env: Bindings,
  signIn: SignIn | null,
  credential: string,
) {
  if (keyPattern.test(credential)) {
    return findLive(env, eq(agentKeys.keyHash, await sha256Hex(credential)))
  }
  const id = signIn && (await agentOfToken(signIn, env, credential))
  return id ? findLive(env, eq(agentKeys.id, id)) : null
}

/** "Last used" is for a person to read, so a failed write never fails the call. */
async function markUsed(
  env: Bindings,
  keyId: string,
  now: number,
): Promise<void> {
  try {
    await getDb(env)
      .update(agentKeys)
      .set({ lastUsedAt: now })
      .where(eq(agentKeys.id, keyId))
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'agent_key_mark_failed',
        key: keyId,
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
}

/** Says where to sign in, so a client that has only the address opens the browser (RFC 9728). */
function challenge(signIn: SignIn | null, sent: boolean): string {
  if (!signIn) return 'Bearer'
  const parts = [
    ...(sent ? ['error="invalid_token"'] : []),
    `resource_metadata="${signIn.origin}${oauthPaths.resource}"`,
  ]
  return `Bearer ${parts.join(', ')}`
}

/**
 * The check of `/mcp`: `Authorization: Bearer` with an agent key, or with the
 * token of an agent that signed in, and nothing else. A session cookie or a
 * write key gets `401`. Sets `productId`, `agentKeyId`, `agentAccess` and
 * `agentSignedIn`.
 */
export const requireAgentKey = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('authorization') ?? ''
  const credential = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1]
  const signIn = signInFor(c.env, c.req.url)
  const live = credential ? await findAgent(c.env, signIn, credential) : null
  if (!live) {
    c.header('WWW-Authenticate', challenge(signIn, credential !== undefined))
    return apiError(
      c,
      401,
      'invalid_key',
      `${signIn ? 'Sign in with the browser, or send' : 'Send'} a live agent key of this product as "Authorization: Bearer ca_…". A person makes one on the Agents screen.`,
    )
  }
  const now = Date.now()
  if (now - (live.lastUsedAt ?? 0) >= limits.agentKeySeenEveryMs) {
    c.executionCtx.waitUntil(markUsed(c.env, live.keyId, now))
  }
  c.set('productId', live.productId)
  c.set('agentKeyId', live.keyId)
  c.set('agentAccess', live.access)
  c.set('agentSignedIn', live.clientId !== null)
  return next()
})
