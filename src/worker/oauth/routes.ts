import { AuthorizationError } from '@cloudflare/workers-oauth-provider'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { nextAgentKeyName } from '../agent-prompt'
import { sessionAccount } from '../auth/session'
import { getDb } from '../db/client'
import { agentAccess, products } from '../db/schema'
import { type AppEnv, apiError, fromOwnOrigin } from '../http'
import { limits } from '../limits'
import { hasRoomFor, listAgentKeys } from '../services/agent-keys'
import { createProduct, productBody } from '../services/products'
import { problemPage, questionPage } from './page'
import { type Chosen, oauthPaths, signInFor } from './server'

/** `/oauth/*` and the two documents under `/.well-known` that lead a client there (docs/MCP.md). */

/** Without sign-in there is nothing here, in the same words as any other path. */
const needsSignIn = createMiddleware<AppEnv>(async (c, next) => {
  const signIn = signInFor(c.env, c.req.url)
  if (!signIn) {
    return apiError(c, 404, 'not_found', 'No route matches this path.')
  }
  c.set('signIn', signIn)
  return next()
})

const bodySize = bodyLimit({
  maxSize: limits.requestBodyBytes,
  onError: (c) =>
    c.json(
      {
        error: 'invalid_request',
        error_description: `Send a body of at most ${limits.requestBodyBytes / 1024} KB.`,
      },
      413,
    ),
})

/** Anyone may register a client, and each one is stored: `AUTH_LIMITER`, by the caller's IP. */
const registerLimit = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method !== 'POST') return next()
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  const { success } = await c.env.AUTH_LIMITER.limit({ key: `register:${ip}` })
  if (success) return next()
  c.header('Retry-After', '60')
  return c.json(
    {
      error: 'temporarily_unavailable',
      error_description:
        'Too many attempts from your network. Wait a minute and try again.',
    },
    429,
  )
})

/** What the library answers itself: metadata, registration and tokens. */
function byLibrary(c: Context<AppEnv>): Promise<Response> {
  return c.var.signIn.server.fetch(
    c.req.raw,
    c.env,
    c.executionCtx as ExecutionContext,
  )
}

/** A name on one line: no control characters, and none that turn the text around. */
function plainName(value: string): string {
  const name = [...value.replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim()]
  // Room for the " 2" of a second one.
  return name.slice(0, limits.agentKeyName.max - 5).join('') || 'Agent'
}

const startAgain = 'Go back to your agent and start the sign-in again.'

/**
 * Only an error the library found after it checked where to send it goes back to
 * the agent. Every other one is shown here: the address cannot be trusted.
 */
function refused(c: Context<AppEnv>, error: unknown) {
  if (error instanceof AuthorizationError && error.redirectTo) {
    return c.redirect(error.redirectTo)
  }
  if (error instanceof AuthorizationError) {
    const why = error.description.replace(/\.$/, '')
    return problemPage(
      c,
      400,
      'This sign-in does not work',
      `${why}. ${startAgain}`,
    )
  }
  throw error
}

function text(form: FormData, name: string): string {
  const value = form.get(name)
  return typeof value === 'string' ? value : ''
}

function ownProducts(c: Context<AppEnv>, accountId: string) {
  return getDb(c.env)
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(and(eq(products.accountId, accountId), isNull(products.deletedAt)))
    .orderBy(desc(products.createdAt))
}

export const oauthRoutes = new Hono<AppEnv>()
  .use(needsSignIn)
  .use(bodySize)
  /** The question. Someone who is not logged in logs in first and comes back here. */
  .get('/authorize', async (c) => {
    const oauth = c.var.signIn.server.getOAuthApi(c.env)
    try {
      const request = await oauth.parseAuthRequest(c.req.raw)
      const account = await sessionAccount(c)
      if (!account) {
        const { pathname, search } = new URL(c.req.url)
        const next = new URLSearchParams({ next: `${pathname}${search}` })
        return c.redirect(`/login?${next}`)
      }
      const agent = await oauth.describeConsent(request)
      const own = await ownProducts(c, account.id)
      const { handle, headers } = await oauth.beginConsent(request)
      for (const cookie of headers.getSetCookie()) {
        c.header('Set-Cookie', cookie, { append: true })
      }
      return questionPage(c, {
        name: plainName(agent.clientName),
        sendsTo: {
          host: agent.redirectHost,
          thisComputer: agent.redirectIsLoopback,
        },
        email: account.email,
        products: own,
        handle,
      })
    } catch (error) {
      return refused(c, error)
    }
  })
  /** The answer. It counts once, from this page, in the browser that opened it, for the person logged in there. */
  .post('/authorize', async (c) => {
    if (!fromOwnOrigin(c)) {
      return problemPage(
        c,
        403,
        'This sign-in does not work',
        `The answer did not come from Catalyst’s own page. ${startAgain}`,
      )
    }
    const account = await sessionAccount(c)
    if (!account) {
      return problemPage(c, 401, 'You are logged out', startAgain)
    }
    const oauth = c.var.signIn.server.getOAuthApi(c.env)
    const form = await c.req.raw.formData()
    const handle = text(form, 'handle')
    try {
      if (text(form, 'decision') !== 'allow') {
        const { redirectTo, headers } = await oauth.denyConsent(
          c.req.raw,
          handle,
          { description: 'The person did not allow it.' },
        )
        return leave(redirectTo, headers)
      }

      const access = agentAccess.find((one) => one === text(form, 'access'))
      const own = await ownProducts(c, account.id)
      const product = own.find((one) => one.id === text(form, 'product'))
      const newName = productBody.safeParse({
        name: text(form, 'product_name'),
      }).data?.name
      if (!access || (!product && !(own.length === 0 && newName))) {
        return problemPage(
          c,
          400,
          'Something is missing',
          'Choose a product and what the agent may do. Go back to the page before this one.',
        )
      }

      // Nothing is made before this: it checks that the answer is a real one.
      const { request, headers } = await oauth.approveConsent(
        c.req.raw,
        handle,
        { scope: access === 'build' ? ['read', 'build'] : ['read'] },
      )
      const { clientName } = await oauth.describeConsent(request)
      if (
        product &&
        !(await hasRoomFor(c.env, product.id, request.clientId, Date.now()))
      ) {
        return problemPage(
          c,
          409,
          'Too many agents',
          `${product.name} has ${limits.activeAgentKeysPerProduct} active agents. Revoke one on its Agents screen. Then start the sign-in again.`,
        )
      }
      const productId =
        product?.id ??
        (
          await createProduct(
            c.env,
            { type: 'person', id: account.id },
            newName ?? '',
          )
        ).id
      const { redirectTo } = await oauth.completeAuthorization({
        request,
        userId: account.id,
        metadata: {},
        scope: request.scope,
        props: {
          productId,
          name: nextAgentKeyName(
            (await listAgentKeys(c.env, productId)).filter(
              (key) => key.revoked_at === null,
            ),
            plainName(clientName),
          ),
          access,
        } satisfies Chosen,
        // `addSignedInAgent` does it, for the same product only.
        revokeExistingGrants: false,
      })
      return leave(redirectTo, headers)
    } catch (error) {
      return refused(c, error)
    }
  })
  .on(['POST', 'OPTIONS'], '/token', byLibrary)
  .on(['POST', 'OPTIONS'], '/register', registerLimit, byLibrary)

/** Back to the agent, with the headers that end this question. */
function leave(redirectTo: string, headers: Headers): Response {
  headers.set('Location', redirectTo)
  headers.set('Referrer-Policy', 'no-referrer')
  return new Response(null, { status: 302, headers })
}

function under(path: string): string {
  return path.replace('/.well-known', '')
}

export const wellKnownRoutes = new Hono<AppEnv>()
  .on(['GET', 'OPTIONS'], under(oauthPaths.server), needsSignIn, byLibrary)
  /** RFC 9728: which server gives out the tokens of `/mcp`. */
  .get(under(oauthPaths.resource), needsSignIn, (c) => {
    const { origin } = c.var.signIn
    c.header('Access-Control-Allow-Origin', '*')
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      resource_name: 'Catalyst',
    })
  })
