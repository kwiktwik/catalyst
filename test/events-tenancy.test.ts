import { expect, it } from 'vitest'
import { call, createProduct, login } from './api'
import { drain, eventRows, identify, newIngest, track } from './ingest'

it("events of product A never appear in product B: B's events API for A's product is 404 and B's own list stays empty", async () => {
  const a = await newIngest()
  await track(a, { event: 'signed_up', user_id: 'u_1', event_id: 'a:1' })
  await identify(a, { user_id: 'u_1', traits: { email: 'a@example.com' } })
  await drain(a)
  expect(await eventRows(a.productId)).toHaveLength(1)

  const b = await login()
  const bProduct = await createProduct(b.session, 'B shop')

  for (const path of [
    `/api/products/${a.productId}/events`,
    `/api/products/${a.productId}/event-names`,
    `/api/products/${a.productId}/users/u_1`,
  ]) {
    const response = await call('GET', path, { session: b.session })
    expect(response.status, path).toBe(404)
    expect(await response.text(), path).not.toContain('a@example.com')
  }

  const own = await call('GET', `/api/products/${bProduct}/events`, {
    session: b.session,
  })
  expect(await own.json()).toEqual({ events: [], next_before: null })
  const names = await call('GET', `/api/products/${bProduct}/event-names`, {
    session: b.session,
  })
  expect(await names.json()).toEqual({ event_names: [] })
  const user = await call('GET', `/api/products/${bProduct}/users/u_1`, {
    session: b.session,
  })
  expect(await user.json()).toEqual({
    user_id: 'u_1',
    profile: null,
    bounced: [],
    events: [],
    mediums: expect.any(Array),
    unsubscribed: [],
    merged: { user_ids: [], moving: false },
  })
})

it("one account's second product does not see the first product's events", async () => {
  const a = await newIngest()
  await track(a, { event: 'signed_up', user_id: 'u_1' })
  await drain(a)
  const second = await createProduct(a.session, 'Second')
  const list = await call('GET', `/api/products/${second}/events`, {
    session: a.session,
  })
  expect(await list.json()).toEqual({ events: [], next_before: null })
})
