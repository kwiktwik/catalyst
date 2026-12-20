import { expect, it } from 'vitest'
import { createKeyOk, createProduct, ping, signup } from './api'

it('R5: a live key answers 200 with its own product id', async () => {
  const { session } = await signup()
  const productId = await createProduct(session)
  const other = await createProduct(session, 'Other')
  const key = await createKeyOk(session, productId)
  await createKeyOk(session, other)

  const response = await ping(`Bearer ${key.secret}`)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: true, product_id: productId })
})

it.each([
  ['no header', undefined],
  ['Bearer nonsense', 'Bearer nonsense'],
  ['a well-formed unknown key', `Bearer ck_${'A'.repeat(43)}`],
])('R5: %s answers 401 invalid_key', async (_label, header) => {
  const response = await ping(header)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({
    error: { code: 'invalid_key' },
  })
})
