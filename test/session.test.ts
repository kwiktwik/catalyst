import { expect, it } from 'vitest'
import { app } from '../src/worker/app'
import { call, createProduct, signup } from './api'

/** Routes that answer without a session (docs/ACCOUNTS.md). */
const open = new Set([
  'GET /api/auth/signup',
  'POST /api/auth/signup',
  'POST /api/auth/login',
])

/** Every `/api` route the app registers, read from the Hono app itself. */
function apiRoutes(): Array<{ method: string; path: string }> {
  const seen = new Set<string>()
  const routes: Array<{ method: string; path: string }> = []
  for (const route of app.routes) {
    // `ALL` entries are middleware and the not-found fallback, not routes.
    if (route.method === 'ALL') continue
    if (!route.path.startsWith('/api/')) continue
    const id = `${route.method} ${route.path}`
    if (open.has(id) || seen.has(id)) continue
    seen.add(id)
    routes.push({ method: route.method, path: route.path })
  }
  return routes
}

function fill(path: string): string {
  return path.replace(/:(\w+)/g, (_match, name: string) => `${name}_x`)
}

it('R9: the route list covers products and keys', () => {
  const ids = apiRoutes().map((r) => `${r.method} ${r.path}`)
  expect(ids).toEqual(
    expect.arrayContaining([
      'GET /api/auth/me',
      'POST /api/auth/logout',
      'GET /api/products',
      'POST /api/products',
      'GET /api/products/:id',
      'PATCH /api/products/:id',
      'GET /api/products/:id/keys',
      'POST /api/products/:id/keys',
      'DELETE /api/products/:id/keys/:keyId',
    ]),
  )
})

it('R9: every /api route but signup and login answers 401 without a cookie', async () => {
  const routes = apiRoutes()
  expect(routes.length).toBeGreaterThan(0)
  for (const route of routes) {
    const response = await call(route.method, fill(route.path), {
      body: route.method === 'GET' ? undefined : { name: 'x' },
    })
    expect(response.status, `${route.method} ${route.path}`).toBe(401)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_logged_in' },
    })
  }
})

it('R9: after Log out the old cookie answers 401', async () => {
  const { session } = await signup()
  const productId = await createProduct(session)
  expect((await call('GET', '/api/auth/me', { session })).status).toBe(200)

  const logout = await call('POST', '/api/auth/logout', { session })
  expect(logout.status).toBe(200)

  for (const path of [
    '/api/auth/me',
    '/api/products',
    `/api/products/${productId}`,
    `/api/products/${productId}/keys`,
  ]) {
    const response = await call('GET', path, { session })
    expect(response.status, path).toBe(401)
  }
})
