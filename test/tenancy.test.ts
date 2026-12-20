import { expect, it } from 'vitest'
import { call, createKeyOk, createProduct, signup } from './api'

it('R3: account B gets 404 on everything under account A product, and an empty list', async () => {
  const a = await signup()
  const b = await signup()
  const productId = await createProduct(a.session, 'A shop')
  const key = await createKeyOk(a.session, productId)

  const calls: Array<[string, string, unknown?]> = [
    ['GET', `/api/products/${productId}`],
    ['PATCH', `/api/products/${productId}`, { name: 'Taken over' }],
    ['GET', `/api/products/${productId}/keys`],
    ['POST', `/api/products/${productId}/keys`, { name: 'Stolen' }],
    ['DELETE', `/api/products/${productId}/keys/${key.id}`],
  ]
  for (const [method, path, body] of calls) {
    const response = await call(method, path, { session: b.session, body })
    expect(response.status, `${method} ${path}`).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_found' },
    })
  }

  const list = await call('GET', '/api/products', { session: b.session })
  expect(await list.json()).toEqual({ products: [] })

  // Nothing B tried changed A's product or keys.
  const own = await call('GET', `/api/products/${productId}`, {
    session: a.session,
  })
  expect(await own.json()).toMatchObject({ product: { name: 'A shop' } })
  const keys = await call('GET', `/api/products/${productId}/keys`, {
    session: a.session,
  })
  const { keys: rows } = (await keys.json()) as {
    keys: Array<{ id: string; revoked_at: string | null }>
  }
  expect(rows).toEqual([
    expect.objectContaining({ id: key.id, revoked_at: null }),
  ])
})
