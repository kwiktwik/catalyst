import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { drain, newIngest, track } from './ingest'

afterEach(() => {
  vi.useRealTimers()
})

const t1 = Date.parse('2026-12-20T10:00:00.000Z')
const t2 = t1 + 60_000
const t3 = t1 + 120_000
const t4 = t1 + 3_600_000

async function trackAt(
  ingest: Awaited<ReturnType<typeof newIngest>>,
  at: number,
  body: Record<string, unknown>,
) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  const response = await track(ingest, body)
  vi.useRealTimers()
  expect(response.status).toBe(202)
}

async function eventNames(ingest: Awaited<ReturnType<typeof newIngest>>) {
  const response = await call(
    'GET',
    `/api/products/${ingest.productId}/event-names`,
    { session: ingest.session },
  )
  expect(response.status).toBe(200)
  return ((await response.json()) as { event_names: unknown[] }).event_names
}

it('R8: three events of two names give two rows with first and last seen; a replay of the oldest changes neither', async () => {
  const ingest = await newIngest()
  await trackAt(ingest, t1, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'a1',
  })
  await trackAt(ingest, t2, {
    event: 'order_paid',
    user_id: 'u_1',
    event_id: 'b1',
  })
  await trackAt(ingest, t3, {
    event: 'signed_up',
    user_id: 'u_2',
    event_id: 'a2',
  })
  await drain(ingest)

  const expected = [
    {
      name: 'order_paid',
      first_seen_at: new Date(t2).toISOString(),
      last_seen_at: new Date(t2).toISOString(),
      sample: false,
    },
    {
      name: 'signed_up',
      first_seen_at: new Date(t1).toISOString(),
      last_seen_at: new Date(t3).toISOString(),
      sample: false,
    },
  ]
  expect(await eventNames(ingest)).toEqual(expected)

  // The oldest event again, an hour later: same event_id, newer received_at.
  await trackAt(ingest, t4, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'a1',
  })
  await drain(ingest)
  expect(await eventNames(ingest)).toEqual(expected)
})
