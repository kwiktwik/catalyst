import {
  GrantType,
  OAuthAuthorizationServer,
  OAuthError,
  type TokenExchangeCallbackOptions,
} from '@cloudflare/workers-oauth-provider'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { agentAccess, agentKeys, products } from '../db/schema'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { addSignedInAgent, isActive } from '../services/agent-keys'
import { Refusal } from '../services/refusal'

/**
 * Browser sign-in for agents (docs/MCP.md): Catalyst as an OAuth 2.1
 * authorization server for its own `/mcp`. The library keeps clients, codes and
 * tokens in `OAUTH_KV`. Who the agent is, what it may do and whether it is
 * revoked is a row of `agent_keys`, like a key, and is read on every call.
 */

export const oauthPaths = {
  authorize: '/oauth/authorize',
  token: '/oauth/token',
  register: '/oauth/register',
  server: '/.well-known/oauth-authorization-server',
  /** RFC 9728: the path of the resource, `/mcp`, comes last. */
  resource: '/.well-known/oauth-protected-resource/mcp',
} as const

/** What a person chose on the consent page. It waits in the grant until the agent fetches its token. */
const chosen = z.object({
  productId: z.string(),
  name: z.string(),
  access: z.enum(agentAccess),
})

export type Chosen = z.output<typeof chosen>

/** What a token stands for after that. */
const connected = z.object({ agentKeyId: z.string() })

const idPrefix = 'agk_'

/**
 * The first exchange makes the agent's row; every later one asks whether it may
 * still come in. `invalid_grant` also ends the grant, and the client signs in again.
 */
async function onExchange({
  env,
  grantType,
  grantId,
  userId,
  clientId,
  props,
}: TokenExchangeCallbackOptions<Bindings>) {
  const now = Date.now()
  if (grantType === GrantType.AUTHORIZATION_CODE) {
    const agentKeyId = `${idPrefix}${grantId}`
    const choice = chosen.parse(props)
    // The person allowed it minutes ago: the product may have moved since.
    const [own] = await getDb(env)
      .select({ id: products.id })
      .from(products)
      .where(
        and(
          eq(products.id, choice.productId),
          eq(products.accountId, userId),
          isNull(products.deletedAt),
        ),
      )
    if (!own) {
      throw new OAuthError('invalid_grant', {
        description:
          'This product is no longer in the account that allowed this. Sign in again.',
      })
    }
    try {
      await addSignedInAgent(
        env,
        { type: 'person', id: userId },
        { id: agentKeyId, clientId, ...choice },
        now,
      )
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
      throw new OAuthError('invalid_grant', { description: error.message })
    }
    return { newProps: { agentKeyId } }
  }
  const { agentKeyId } = connected.parse(props)
  const db = getDb(env)
  const [live] = await db
    .select({ id: agentKeys.id })
    .from(agentKeys)
    .innerJoin(products, eq(products.id, agentKeys.productId))
    .where(
      and(
        eq(agentKeys.id, agentKeyId),
        isActive(now),
        isNull(products.deletedAt),
      ),
    )
  if (!live) {
    throw new OAuthError('invalid_grant', {
      description: 'This agent was revoked. Sign in again.',
    })
  }
  await db
    .update(agentKeys)
    .set({ expiresAt: now + limits.agentSignInMs })
    .where(eq(agentKeys.id, agentKeyId))
}

const signInSeconds = limits.agentSignInMs / 1000

function newServer(origin: string) {
  return new OAuthAuthorizationServer<Bindings>({
    issuer: origin,
    resources: [`${origin}/mcp`],
    authorizeEndpoint: oauthPaths.authorize,
    tokenEndpoint: oauthPaths.token,
    clientRegistrationEndpoint: oauthPaths.register,
    scopesSupported: [...agentAccess],
    refreshTokenTTL: signInSeconds,
    refreshTokenIdleTTL: signInSeconds,
    tokenExchangeCallback: onExchange,
  })
}

export type SignIn = {
  origin: string
  server: ReturnType<typeof newServer>
}

/** The last one built: a Worker serves one origin. */
let built: SignIn | null = null

/**
 * The sign-in of this Catalyst, or `null` where agents use keys only: without
 * the binding `OAUTH_KV`, and on any other address than `PUBLIC_URL`, because
 * the tokens and the login belong to that one.
 */
export function signInFor(env: Bindings, requestUrl: string): SignIn | null {
  if (!env.OAUTH_KV || !URL.canParse(env.PUBLIC_URL)) return null
  const { origin } = new URL(env.PUBLIC_URL)
  if (new URL(requestUrl).origin !== origin) return null
  if (built?.origin !== origin) built = { origin, server: newServer(origin) }
  return built
}

/** The agent a token belongs to, or `null` for a token that is not valid. */
export async function agentOfToken(
  { origin, server }: SignIn,
  env: Bindings,
  token: string,
): Promise<string | null> {
  const valid = await server.validateToken(`${origin}/mcp`, token, env)
  return connected.safeParse(valid?.props).data?.agentKeyId ?? null
}

/**
 * Removes the tokens of a revoked agent. It is refused already, because its row
 * says so, so a failure here is only logged. `accountId` is the account that
 * signed it in: the library files the grant under it, also after the product moved.
 */
export async function forgetGrant(
  env: Bindings,
  requestUrl: string,
  accountId: string,
  agentKeyId: string,
): Promise<void> {
  const signIn = signInFor(env, requestUrl)
  if (!signIn) return
  try {
    await signIn.server
      .getOAuthApi(env)
      .revokeGrant(agentKeyId.slice(idPrefix.length), accountId)
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'oauth_revoke_failed',
        key: agentKeyId,
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
}
