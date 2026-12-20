import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { getDb } from '../db/client'
import { accounts } from '../db/schema'
import { type AppEnv, apiError, jsonBody } from '../http'
import { limits } from '../limits'
import { burnPasswordCheck, hashPassword, verifyPassword } from './password'
import { createSession, endSession, setSessionCookie } from './session'

const email = z
  .string({ error: 'Enter your email address.' })
  .trim()
  .toLowerCase()
  .pipe(
    z
      .email({ error: 'Enter a valid email address.' })
      .max(254, { error: 'Enter a valid email address.' }),
  )

const signupBody = z.object({
  email,
  password: z
    .string({ error: 'Enter a password.' })
    .min(limits.password.min, {
      error: `Use a password of at least ${limits.password.min} characters.`,
    })
    .max(limits.password.max, {
      error: `Use a password of at most ${limits.password.max} characters.`,
    }),
})

const loginBody = z.object({
  email,
  password: z
    .string({ error: 'Enter your password.' })
    .min(1, { error: 'Enter your password.' })
    .max(limits.password.max, { error: 'The email or password is wrong.' }),
})

/** `AUTH_LIMITER`, keyed by the caller's IP: 10 signup or login attempts a minute. */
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

function signupOpen(allow: string): boolean {
  return allow === 'true'
}

/** `/api/auth`. `app.ts` puts every route but signup and login behind the session check. */
export const authRoutes = new Hono<AppEnv>()
  /** Whether the Sign up screen may offer the form. */
  .get('/signup', (c) => c.json({ open: signupOpen(c.env.ALLOW_SIGNUP) }))
  .post('/signup', authLimit, jsonBody(signupBody), async (c) => {
    if (!signupOpen(c.env.ALLOW_SIGNUP)) {
      return apiError(
        c,
        403,
        'signup_closed',
        'Sign-up is closed. Ask the owner of this Catalyst for an account.',
      )
    }
    const body = c.req.valid('json')
    const db = getDb(c.env)
    const [taken] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.email, body.email))
      .limit(1)
    if (taken) {
      return apiError(
        c,
        409,
        'email_taken',
        'An account with this email already exists. Log in instead.',
      )
    }
    const now = Date.now()
    const id = `acct_${crypto.randomUUID()}`
    const passwordHash = await hashPassword(body.password)
    try {
      await db
        .insert(accounts)
        .values({ id, email: body.email, passwordHash, createdAt: now })
    } catch (error) {
      // Only the unique index on email means "taken" (two signups with one
      // email at once). Any other failure is a 500 from app.onError.
      if (!isUniqueViolation(error)) throw error
      return apiError(
        c,
        409,
        'email_taken',
        'An account with this email already exists. Log in instead.',
      )
    }
    setSessionCookie(c, await createSession(c.env, id, now))
    return c.json({ account: { id, email: body.email } }, 201)
  })
  .post('/login', authLimit, jsonBody(loginBody), async (c) => {
    const body = c.req.valid('json')
    const [account] = await getDb(c.env)
      .select()
      .from(accounts)
      .where(eq(accounts.email, body.email))
      .limit(1)
    let ok = false
    if (account) {
      ok = await verifyPassword(body.password, account.passwordHash)
    } else {
      await burnPasswordCheck(body.password)
    }
    if (!account || !ok) {
      return apiError(
        c,
        401,
        'invalid_credentials',
        'The email or password is wrong.',
      )
    }
    setSessionCookie(c, await createSession(c.env, account.id, Date.now()))
    return c.json({ account: { id: account.id, email: account.email } })
  })
  .post('/logout', async (c) => {
    await endSession(c)
    return c.json({ ok: true as const })
  })
  .get('/me', (c) => c.json({ account: c.var.account }))
