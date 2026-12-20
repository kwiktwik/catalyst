import { expect, it } from 'vitest'
import { call, createProduct, newEmail, newIp, signup } from './api'

it('R8: the eleventh login from one IP in a row answers 429', async () => {
  const ip = newIp()
  const statuses: number[] = []
  for (let i = 0; i < 11; i++) {
    const response = await call('POST', '/api/auth/login', {
      ip,
      body: { email: newEmail(), password: 'not the password at all' },
    })
    statuses.push(response.status)
  }
  expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401))
  expect(statuses[10]).toBe(429)

  // Another IP is not held back.
  const other = await call('POST', '/api/auth/login', {
    body: { email: newEmail(), password: 'not the password at all' },
  })
  expect(other.status).toBe(401)
})

it('R8: POST /api/products with Origin https://evil.example answers 403 and creates nothing', async () => {
  const { session } = await signup()
  const response = await call('POST', '/api/products', {
    session,
    headers: { origin: 'https://evil.example' },
    body: { name: 'From elsewhere' },
  })
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({
    error: { code: 'forbidden_origin' },
  })

  const list = await call('GET', '/api/products', { session })
  expect(await list.json()).toEqual({ products: [] })

  // The same call from the app's own origin goes through.
  await createProduct(session)
})
