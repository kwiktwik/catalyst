import { and, eq, gt } from 'drizzle-orm'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { randomBytes, sha256Hex, toBase64Url } from '../crypto'
import { getDb } from '../db/client'
import { accounts, sessions } from '../db/schema'
import type { Bindings } from '../env'
import { type AppEnv, apiError, type SessionAccount } from '../http'
import { limits } from '../limits'

export const sessionCookie = 'catalyst_session'

/** Stores the SHA-256 of a new random token and returns the token for the cookie. */
export async function createSession(
  env: Bindings,
  accountId: string,
  now: number,
): Promise<string> {
  const token = toBase64Url(randomBytes(32))
  await getDb(env)
    .insert(sessions)
    .values({
      id: await sha256Hex(token),
      accountId,
      expiresAt: now + limits.sessionTtlMs,
      createdAt: now,
    })
  return token
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, sessionCookie, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: Math.floor(limits.sessionTtlMs / 1000),
  })
}

export async function endSession(c: Context<AppEnv>): Promise<void> {
  const token = getCookie(c, sessionCookie)
  if (token) {
    await getDb(c.env)
      .delete(sessions)
      .where(eq(sessions.id, await sha256Hex(token)))
  }
  deleteCookie(c, sessionCookie, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
  })
}

/** The account of the live session the cookie names, or `null`. */
export async function sessionAccount(
  c: Context<AppEnv>,
): Promise<SessionAccount | null> {
  const token = getCookie(c, sessionCookie)
  if (!token) return null
  const [row] = await getDb(c.env)
    .select({ id: accounts.id, email: accounts.email })
    .from(sessions)
    .innerJoin(accounts, eq(accounts.id, sessions.accountId))
    .where(
      and(
        eq(sessions.id, await sha256Hex(token)),
        gt(sessions.expiresAt, Date.now()),
      ),
    )
    .limit(1)
  return row ?? null
}

/** Answers `401` unless the cookie names a live session; sets `account` otherwise. */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const account = await sessionAccount(c)
  if (!account) {
    return apiError(c, 401, 'not_logged_in', 'Log in to continue.')
  }
  c.set('account', account)
  return next()
})
