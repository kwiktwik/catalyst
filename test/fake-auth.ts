/**
 * A stand-in for KwikTwik common auth (thecurio-auth, entrypoint CatalystAuth), served to the
 * Worker as the `AUTH` binding in tests. It runs in Node, outside the Workers runtime.
 *
 * `POST /v1/sessions` with `credential.code`:
 * - `ok.<base64url email>`: a verified Google account with that email
 * - `unverified.<base64url email>`: the same, email not verified
 * - anything else: `401 UNAUTHORIZED`, as a used or expired code answers
 * The subject is `sub-<email>`, so one email is one person.
 */
export function testLoginCode(
  email: string,
  kind: 'ok' | 'unverified' = 'ok',
): string {
  return `${kind}.${Buffer.from(email).toString('base64url')}`.padEnd(16, '=')
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export async function fakeAuth(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname
  const body = (await request.json()) as {
    appId?: string
    credential?: { provider?: string; code?: string }
  }
  if (body.appId !== 'catalyst') {
    return json({ ok: false, error: 'Wrong app', code: 'FORBIDDEN' }, 403)
  }
  if (path === '/v1/sessions/revoke') return json({ ok: true })
  if (path !== '/v1/sessions' || body.credential?.provider !== 'web') {
    return json(
      { ok: false, error: 'Bad request', code: 'INVALID_REQUEST' },
      400,
    )
  }
  const [kind, encoded] = (body.credential.code ?? '')
    .replace(/=+$/, '')
    .split('.')
  if ((kind !== 'ok' && kind !== 'unverified') || !encoded) {
    return json({ ok: false, error: 'Code used', code: 'UNAUTHORIZED' }, 401)
  }
  const email = Buffer.from(encoded, 'base64url').toString()
  return json({
    ok: true,
    sessionId: crypto.randomUUID(),
    appId: 'catalyst',
    userId: `sub-${email.toLowerCase()}`,
    previousUserId: null,
    created: true,
    upgradedInPlace: false,
    anonymous: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    token: crypto.randomUUID(),
    tokenKind: 'session',
    contact: {
      email,
      name: null,
      image: null,
      emailVerified: kind === 'ok',
      provider: 'google',
      subject: email,
    },
  })
}
