import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { call, newEmail, sessionFrom, signup } from './api'

const thirtyDays = 30 * 24 * 60 * 60

describe('R2: the session cookie and what D1 keeps', () => {
  it('sets catalyst_session HttpOnly, Secure, SameSite=Lax for 30 days on signup and on login', async () => {
    const email = newEmail()
    const password = 'correct horse battery'
    const signupResponse = await call('POST', '/api/auth/signup', {
      body: { email, password },
    })
    expect(signupResponse.status).toBe(201)
    const loginResponse = await call('POST', '/api/auth/login', {
      body: { email, password },
    })
    expect(loginResponse.status).toBe(200)

    for (const response of [signupResponse, loginResponse]) {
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
    }
  })

  it('stores pbkdf2$100000$… and never the password', async () => {
    const password = 'a password nobody else uses 7f3c'
    const { email } = await signup(newEmail(), password)
    const row = await env.DB.prepare(
      'SELECT password_hash FROM accounts WHERE email = ?',
    )
      .bind(email)
      .first<{ password_hash: string }>()
    expect(row?.password_hash.startsWith('pbkdf2$100000$')).toBe(true)
    expect(row?.password_hash).not.toContain(password)
  })

  it('stores a session id that is not the cookie value', async () => {
    const { email, session } = await signup()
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

  it('answers a wrong password and an unknown email with the same status and body', async () => {
    const { email } = await signup()
    const wrong = await call('POST', '/api/auth/login', {
      body: { email, password: 'not the password at all' },
    })
    const unknown = await call('POST', '/api/auth/login', {
      body: { email: newEmail(), password: 'not the password at all' },
    })
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(await wrong.text()).toBe(await unknown.text())
    expect(sessionFrom(wrong)).toBeNull()
    expect(sessionFrom(unknown)).toBeNull()
  })
})

describe('R7: ALLOW_SIGNUP "false"', () => {
  const closed = { ...env, ALLOW_SIGNUP: 'false' }

  it('answers signup 403 signup_closed, creates nothing, and login still works', async () => {
    const existing = await signup()
    const email = newEmail()

    const refused = await call('POST', '/api/auth/signup', {
      env: closed,
      body: { email, password: 'correct horse battery' },
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({
      error: { code: 'signup_closed' },
    })
    const row = await env.DB.prepare('SELECT id FROM accounts WHERE email = ?')
      .bind(email)
      .first()
    expect(row).toBeNull()

    const login = await call('POST', '/api/auth/login', {
      env: closed,
      body: { email: existing.email, password: existing.password },
    })
    expect(login.status).toBe(200)
    expect(sessionFrom(login)).not.toBeNull()

    const open = await call('GET', '/api/auth/signup', { env: closed })
    expect(await open.json()).toEqual({ open: false })
  })
})
