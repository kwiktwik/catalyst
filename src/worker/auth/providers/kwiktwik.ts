import { z } from 'zod'
import { LoginFailed, type LoginProvider, returnUrl } from './types'

/**
 * KwikTwik common auth: the shared `thecurio-auth` worker, app `catalyst`, through the
 * service binding `AUTH` (entrypoint `CatalystAuth`, wrangler.jsonc). Google sign-in runs
 * on auth.kwiktwik.com, which sends the browser back to `PUBLIC_URL` with
 * `#thecurio_code=<code>` (or `#thecurio_error=cancelled|google_failed`). The code is
 * single use, one minute, and only for app `catalyst`.
 *
 * auth.kwiktwik.com only returns to origins its registry lists for the app
 * (`webOrigins` in thecurious apps/auth/src/apps.ts): https://catalyst.kwiktwik.com.
 * Other hosts do not show the button.
 */
const authOrigin = 'https://auth.kwiktwik.com'
const appId = 'catalyst'

const issuedSession = z.object({
  ok: z.literal(true),
  userId: z.string().min(1),
  token: z.string().min(1),
  contact: z.object({
    email: z.string().nullable(),
    emailVerified: z.boolean(),
  }),
})

const failure = z.object({ code: z.string() })

/** Codes that mean the person's sign-in did not hold, not that the service is down. */
const refusedCodes = new Set([
  'INVALID_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'AUTH_FAILED',
])

function publicOrigin(publicUrl: string): string | null {
  try {
    return new URL(publicUrl).origin
  } catch {
    return null
  }
}

async function post(
  auth: Fetcher,
  path: string,
  body: object,
): Promise<Response> {
  return auth.fetch(
    new Request(`https://auth.internal${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId, ...body }),
    }),
  )
}

export const kwiktwikProvider: LoginProvider = {
  id: 'kwiktwik',
  label: 'Continue with Google',
  kind: 'redirect',
  start({ env, url }) {
    const origin = publicOrigin(env.PUBLIC_URL)
    if (!env.AUTH || origin === null || url.origin !== origin) return null
    const start = new URL('/google/start', authOrigin)
    start.searchParams.set('app', appId)
    start.searchParams.set('return', returnUrl(origin, 'kwiktwik'))
    return { startUrl: start.toString() }
  },
  async finish({ env, waitUntil }, params) {
    const error = params.thecurio_error
    if (error) {
      throw new LoginFailed(
        401,
        error === 'cancelled' ? 'login_cancelled' : 'login_failed',
        error === 'cancelled'
          ? 'Google sign-in was cancelled.'
          : 'Could not sign in with Google. Try again.',
      )
    }
    const code = params.thecurio_code ?? ''
    if (code.length < 16 || code.length > 128) {
      throw new LoginFailed(
        401,
        'login_failed',
        'Google sign-in expired. Try again.',
      )
    }
    if (!env.AUTH) {
      throw new LoginFailed(
        502,
        'login_unavailable',
        'Log in is not set up on this Catalyst.',
      )
    }
    let response: Response
    try {
      response = await post(env.AUTH, '/v1/sessions', {
        credential: { provider: 'web', code },
      })
    } catch {
      throw new LoginFailed(
        502,
        'login_unavailable',
        'Log in is not available right now. Try again in a moment.',
      )
    }
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const parsed = failure.safeParse(body)
      if (parsed.success && refusedCodes.has(parsed.data.code)) {
        throw new LoginFailed(
          401,
          'login_failed',
          'Google sign-in expired. Try again.',
        )
      }
      throw new LoginFailed(
        502,
        'login_unavailable',
        'Log in is not available right now. Try again in a moment.',
      )
    }
    const session = issuedSession.safeParse(body)
    if (!session.success) {
      throw new LoginFailed(
        502,
        'login_unavailable',
        'Log in is not available right now. Try again in a moment.',
      )
    }
    // Catalyst keeps its own session; the common-auth one is not needed after this.
    waitUntil(
      post(env.AUTH, '/v1/sessions/revoke', {
        token: session.data.token,
      }).catch(() => undefined),
    )
    const { email, emailVerified } = session.data.contact
    if (!email || !emailVerified) {
      throw new LoginFailed(
        403,
        'email_unverified',
        'Your Google account has no verified email.',
      )
    }
    return { subject: session.data.userId, email: email.toLowerCase() }
  },
}
