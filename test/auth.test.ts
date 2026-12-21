import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { call, login, loginWith, newEmail, sessionFrom } from './api'
import { testLoginCode } from './fake-auth'

const thirtyDays = 30 * 24 * 60 * 60

async function accountRows(email: string) {
  const { results } = await env.DB.prepare(
    'SELECT id FROM accounts WHERE email = ?',
  )
    .bind(email.toLowerCase())
    .all<{ id: string }>()
  return results
}

describe('R2: the session cookie and what D1 keeps', () => {
  it('sets catalyst_session HttpOnly, Secure, SameSite=Lax for 30 days', async () => {
    const response = await loginWith(testLoginCode(newEmail()))
    expect(response.status).toBe(200)
    const line = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('catalyst_session='))
    expect(line).toBeDefined()
    const attributes = (line ?? '')
      .split(';')
      .slice(1)
      .map((part) => part.trim().toLowerCase())
    expect(attributes).toContain('httponly')
    expect(attributes).toContain('secure')
    expect(attributes).toContain('samesite=lax')
    expect(attributes).toContain(`max-age=${thirtyDays}`)
  })

  it('stores a session id that is not the cookie value', async () => {
    const { email, session } = await login()
    const { results } = await env.DB.prepare(
      'SELECT s.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE a.email = ?',
    )
      .bind(email)
      .all<Record<string, unknown>>()
    expect(results).toHaveLength(1)
    const row = results[0] ?? {}
    expect(row.id).not.toBe(session)
    for (const value of Object.values(row)) {
      expect(String(value)).not.toContain(session)
    }
  })
})

describe('the kwiktwik provider', () => {
  it('makes one account on the first login and reuses it after', async () => {
    const email = newEmail()
    const first = await loginWith(testLoginCode(email))
    const second = await loginWith(testLoginCode(email.toUpperCase()))
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const a = (await first.json()) as { account: { id: string } }
    const b = (await second.json()) as { account: { id: string } }
    expect(b.account.id).toBe(a.account.id)
    expect(await accountRows(email)).toHaveLength(1)
    const identity = await env.DB.prepare(
      'SELECT provider, subject FROM identities WHERE account_id = ?',
    )
      .bind(a.account.id)
      .all()
    expect(identity.results).toEqual([
      { provider: 'kwiktwik', subject: `sub-${email}` },
    ])
  })

  it('links an account made before, matched by verified email', async () => {
    const email = newEmail()
    await env.DB.prepare(
      'INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?)',
    )
      .bind('acct_before', email, Date.now())
      .run()
    const response = await loginWith(testLoginCode(email))
    expect(await response.json()).toEqual({
      account: { id: 'acct_before', email },
    })
  })

  it('refuses a used code and an unverified email, and makes nothing', async () => {
    const used = await loginWith('a-code-already-used')
    expect(used.status).toBe(401)
    expect(await used.json()).toMatchObject({ error: { code: 'login_failed' } })
    expect(sessionFrom(used)).toBeNull()

    const email = newEmail()
    const unverified = await loginWith(testLoginCode(email, 'unverified'))
    expect(unverified.status).toBe(403)
    expect(await unverified.json()).toMatchObject({
      error: { code: 'email_unverified' },
    })
    expect(await accountRows(email)).toHaveLength(0)
  })

  it('says a cancelled Google sign-in was cancelled', async () => {
    const response = await call('POST', '/api/auth/login/kwiktwik', {
      body: { params: { thecurio_error: 'cancelled' } },
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({
      error: { code: 'login_cancelled' },
    })
  })

  it('offers its button only on PUBLIC_URL, starting at auth.kwiktwik.com', async () => {
    const elsewhere = await call('GET', '/api/auth/providers')
    expect(await elsewhere.json()).toEqual({ providers: [], signupOpen: true })

    const here = await call('GET', '/api/auth/providers', {
      env: { ...env, PUBLIC_URL: 'https://catalyst.test' },
    })
    const body = (await here.json()) as {
      providers: Array<{ id: string; kind: string; startUrl: string }>
    }
    expect(body.providers).toHaveLength(1)
    expect(body.providers[0]?.id).toBe('kwiktwik')
    const start = new URL(body.providers[0]?.startUrl ?? '')
    expect(start.origin + start.pathname).toBe(
      'https://auth.kwiktwik.com/google/start',
    )
    expect(start.searchParams.get('app')).toBe('catalyst')
    expect(start.searchParams.get('return')).toBe(
      'https://catalyst.test/login/return/kwiktwik',
    )
  })
})

describe('LOGIN_PROVIDERS', () => {
  const withDev = { ...env, LOGIN_PROVIDERS: 'kwiktwik,dev' }

  it('answers 404 for a provider it does not name', async () => {
    const response = await call('POST', '/api/auth/login/dev', {
      body: { params: { email: newEmail() } },
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: 'unknown_provider' },
    })
  })

  it('lets dev log in on localhost only', async () => {
    const email = newEmail()
    const deployed = await call('POST', '/api/auth/login/dev', {
      env: withDev,
      body: { params: { email } },
    })
    expect(deployed.status).toBe(403)
    expect(await accountRows(email)).toHaveLength(0)

    const local = await call('POST', '/api/auth/login/dev', {
      env: withDev,
      host: 'http://localhost:5173',
      body: { params: { email } },
    })
    expect(local.status).toBe(200)
    expect(sessionFrom(local)).not.toBeNull()

    const list = await call('GET', '/api/auth/providers', {
      env: withDev,
      host: 'http://localhost:5173',
    })
    expect(await list.json()).toEqual({
      providers: [
        { id: 'dev', label: 'Continue', kind: 'email', startUrl: null },
      ],
      signupOpen: true,
    })
  })

  it('puts a bad dev email next to Email', async () => {
    const response = await call('POST', '/api/auth/login/dev', {
      env: withDev,
      host: 'http://localhost:5173',
      body: { params: { email: 'not-an-email' } },
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_email' },
    })
  })
})

describe('R7: ALLOW_SIGNUP "false"', () => {
  const closed = { ...env, ALLOW_SIGNUP: 'false' }

  it('refuses a new person with 403 signup_closed, and an existing one still logs in', async () => {
    const existing = await login()
    const email = newEmail()

    const refused = await loginWith(testLoginCode(email), { env: closed })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({
      error: { code: 'signup_closed' },
    })
    expect(await accountRows(email)).toHaveLength(0)

    const again = await loginWith(testLoginCode(existing.email), {
      env: closed,
    })
    expect(again.status).toBe(200)
    expect(sessionFrom(again)).not.toBeNull()

    const list = await call('GET', '/api/auth/providers', { env: closed })
    expect(await list.json()).toMatchObject({ signupOpen: false })
  })
})
