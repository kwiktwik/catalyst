import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { getDb } from '../db/client'
import { accounts, identities } from '../db/schema'
import type { Bindings } from '../env'
import { type AppEnv, apiError, jsonBody, type SessionAccount } from '../http'
import {
  enabledProviders,
  type LoginContext,
  LoginFailed,
  type LoginIdentity,
} from './providers'
import { createSession, endSession, setSessionCookie } from './session'

const loginBody = z.object({
  /** `redirect` providers: every query and fragment parameter of the return URL. `email`: `{ email }`. */
  params: z.record(z.string().max(100), z.string().max(4096)),
})

/** `AUTH_LIMITER`, keyed by the caller's IP: 10 login attempts a minute. */
const authLimit = createMiddleware<AppEnv>(async (c, next) => {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  const { success } = await c.env.AUTH_LIMITER.limit({ key: ip })
  if (!success) {
    return apiError(
      c,
      429,
      'rate_limited',
      'Too many attempts from your network. Wait a minute and try again.',
    )
  }
  return next()
})

function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (e.message.includes('UNIQUE constraint failed')) return true
  }
  return false
}

function signupOpen(env: Bindings): boolean {
  return env.ALLOW_SIGNUP === 'true'
}

const signupClosed = new LoginFailed(
  403,
  'signup_closed',
  'Sign-up is closed. Ask the owner of this Catalyst for an account.',
)

/**
 * The account of this person: the one their identity already points to, else the one with
 * their verified email (an account from before this provider), else a new one while
 * sign-up is open.
 */
async function accountFor(
  env: Bindings,
  provider: string,
  identity: LoginIdentity,
  now: number,
): Promise<SessionAccount> {
  const db = getDb(env)
  const [linked] = await db
    .select({ id: accounts.id, email: accounts.email })
    .from(identities)
    .innerJoin(accounts, eq(accounts.id, identities.accountId))
    .where(
      and(
        eq(identities.provider, provider),
        eq(identities.subject, identity.subject),
      ),
    )
    .limit(1)
  if (linked) return linked

  const [byEmail] = await db
    .select({ id: accounts.id, email: accounts.email })
    .from(accounts)
    .where(eq(accounts.email, identity.email))
    .limit(1)
  let account = byEmail
  if (!account) {
    if (!signupOpen(env)) throw signupClosed
    const id = `acct_${crypto.randomUUID()}`
    try {
      await db
        .insert(accounts)
        .values({ id, email: identity.email, createdAt: now })
      account = { id, email: identity.email }
    } catch (error) {
      // Two first logins with one email at once: the other one made the account.
      if (!isUniqueViolation(error)) throw error
      const [raced] = await db
        .select({ id: accounts.id, email: accounts.email })
        .from(accounts)
        .where(eq(accounts.email, identity.email))
        .limit(1)
      if (!raced) throw error
      account = raced
    }
  }
  await db
    .insert(identities)
    .values({
      provider,
      subject: identity.subject,
      accountId: account.id,
      createdAt: now,
    })
    .onConflictDoNothing()
  return account
}

/** `/api/auth`. `app.ts` puts every route but `providers` and `login/:provider` behind the session check. */
export const authRoutes = new Hono<AppEnv>()
  /** The ways to log in on this host, for the Log in screen. */
  .get('/providers', (c) => {
    const context: LoginContext = {
      env: c.env,
      url: new URL(c.req.url),
      waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    }
    const providers = enabledProviders(c.env).flatMap((provider) => {
      const start = provider.start(context)
      if (!start) return []
      return [
        {
          id: provider.id,
          label: provider.label,
          kind: provider.kind,
          startUrl: start.startUrl,
        },
      ]
    })
    return c.json({ providers, signupOpen: signupOpen(c.env) })
  })
  .post('/login/:provider', authLimit, jsonBody(loginBody), async (c) => {
    const provider = enabledProviders(c.env).find(
      (p) => p.id === c.req.param('provider'),
    )
    if (!provider) {
      return apiError(
        c,
        404,
        'unknown_provider',
        'This way to log in is not set up on this Catalyst.',
      )
    }
    const context: LoginContext = {
      env: c.env,
      url: new URL(c.req.url),
      waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    }
    try {
      const identity = await provider.finish(
        context,
        c.req.valid('json').params,
      )
      const now = Date.now()
      const account = await accountFor(c.env, provider.id, identity, now)
      setSessionCookie(c, await createSession(c.env, account.id, now))
      return c.json({ account })
    } catch (error) {
      if (error instanceof LoginFailed) {
        return apiError(c, error.status, error.code, error.message)
      }
      throw error
    }
  })
  .post('/logout', async (c) => {
    await endSession(c)
    return c.json({ ok: true as const })
  })
  .get('/me', (c) => c.json({ account: c.var.account }))
