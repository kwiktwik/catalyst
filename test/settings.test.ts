import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { call, createProduct, login } from './api'
import { seedEvent } from './retention'
import { day } from './waits'

/** KWIK-2167 1.6: the prune's counts cover every product, so no product's Settings answer holds them. */
it("Settings answers with the clean-up's time and nothing about other products", async () => {
  const now = Date.UTC(2026, 11, 22, 3, 0, 0)
  const busy = await login()
  const quiet = await login()
  const busyId = await createProduct(busy.session)
  const quietId = await createProduct(quiet.session)
  for (const n of [1, 2, 3]) {
    await seedEvent(busyId, `old_${n}`, now - 100 * day)
  }
  expect(await prune(env, now)).toMatchObject({ events: 3 })

  for (const [id, session] of [
    [busyId, busy.session],
    [quietId, quiet.session],
  ] as const) {
    const response = await call('GET', `/api/products/${id}/settings`, {
      session,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      retention: { event_days: 90, delivery_days: 180 },
      last_prune: { ran_at: new Date(now).toISOString() },
    })
  }
})
