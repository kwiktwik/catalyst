import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import {
  call,
  createKey,
  createKeyOk,
  createProduct,
  ping,
  signup,
} from './api'

afterEach(() => {
  vi.useRealTimers()
})

it('R4: the key is returned once; the list and D1 never hold it', async () => {
  const { session } = await signup()
  const productId = await createProduct(session)
  const key = await createKeyOk(session, productId)
  expect(key.secret).toMatch(/^ck_[A-Za-z0-9_-]{43}$/)
  expect(key.last4).toBe(key.secret.slice(-4))

  const list = await call('GET', `/api/products/${productId}/keys`, {
    session,
  })
  expect(list.status).toBe(200)
  const text = await list.text()
  expect(text).not.toContain(key.secret)
  expect(text).toContain(key.last4)

  const { results } = await env.DB.prepare('SELECT * FROM write_keys').all<
    Record<string, unknown>
  >()
  expect(results.length).toBeGreaterThan(0)
  for (const row of results) {
    for (const value of Object.values(row)) {
      expect(value).not.toBe(key.secret)
      expect(String(value)).not.toContain(key.secret)
    }
  }
})

it('R6: a revoked key is listed with revoked_at and answers 401 once 60 seconds have passed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { session } = await signup()
  const productId = await createProduct(session)
  const key = await createKeyOk(session, productId)

  // Warm this isolate's key cache, so the revoke has to outlive it.
  expect((await ping(`Bearer ${key.secret}`)).status).toBe(200)

  const revoke = await call(
    'DELETE',
    `/api/products/${productId}/keys/${key.id}`,
    { session },
  )
  expect(revoke.status).toBe(200)

  const list = await call('GET', `/api/products/${productId}/keys`, {
    session,
  })
  const { keys } = (await list.json()) as {
    keys: Array<{ id: string; revoked_at: string | null }>
  }
  const row = keys.find((k) => k.id === key.id)
  expect(row?.revoked_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)

  vi.advanceTimersByTime(60_001)
  const after = await ping(`Bearer ${key.secret}`)
  expect(after.status).toBe(401)
  expect(await after.json()).toMatchObject({ error: { code: 'invalid_key' } })
})

it('R6: a sixth active key is refused with 409 key_limit and a sentence; after a revoke it is allowed', async () => {
  const { session } = await signup()
  const productId = await createProduct(session)
  const first = await createKeyOk(session, productId, 'Key 1')
  for (let i = 2; i <= 5; i++) await createKeyOk(session, productId, `Key ${i}`)

  const sixth = await createKey(session, productId, 'Key 6')
  expect(sixth.status).toBe(409)
  const body = (await sixth.json()) as {
    error: { code: string; message: string }
  }
  expect(body.error.code).toBe('key_limit')
  expect(body.error.message).toMatch(/^[A-Z].*\.$/)

  const { results } = await env.DB.prepare(
    'SELECT id FROM write_keys WHERE product_id = ?',
  )
    .bind(productId)
    .all()
  expect(results).toHaveLength(5)

  await call('DELETE', `/api/products/${productId}/keys/${first.id}`, {
    session,
  })
  expect((await createKey(session, productId, 'Key 6')).status).toBe(201)
})
