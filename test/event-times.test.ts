import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { drain, eventRows, newIngest, track } from './ingest'

afterEach(() => {
  vi.useRealTimers()
})

const now = Date.parse('2026-12-20T10:00:00.000Z')
const day = 24 * 60 * 60 * 1000

async function storedTimes(occurredAt: string | undefined) {
  const ingest = await newIngest()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const response = await track(ingest, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'e_1',
    ...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
  })
  vi.useRealTimers()
  expect(response.status).toBe(202)
  await drain(ingest)

  const [row] = await eventRows(ingest.productId)
  // The opened row on the Events screen shows the API's two times.
  const list = await call('GET', `/api/products/${ingest.productId}/events`, {
    session: ingest.session,
  })
  const { events } = (await list.json()) as {
    events: Array<{ occurred_at: string; received_at: string }>
  }
  return { row, api: events[0] }
}

it('R5: no occurred_at stores occurred_at equal to received_at', async () => {
  const { row, api } = await storedTimes(undefined)
  expect(row?.received_at).toBe(now)
  expect(row?.occurred_at).toBe(now)
  expect(api).toMatchObject({
    occurred_at: '2026-12-20T10:00:00.000Z',
    received_at: '2026-12-20T10:00:00.000Z',
  })
})

it('R5: an occurred_at in the past is kept as sent', async () => {
  const { row, api } = await storedTimes('2026-12-19T08:30:00.000Z')
  expect(row?.received_at).toBe(now)
  expect(row?.occurred_at).toBe(Date.parse('2026-12-19T08:30:00.000Z'))
  expect(api).toMatchObject({
    occurred_at: '2026-12-19T08:30:00.000Z',
    received_at: '2026-12-20T10:00:00.000Z',
  })
})

it('R5: an occurred_at a day in the future is stored as received_at', async () => {
  const { row, api } = await storedTimes(new Date(now + day).toISOString())
  expect(row?.received_at).toBe(now)
  expect(row?.occurred_at).toBe(now)
  expect(api).toMatchObject({
    occurred_at: '2026-12-20T10:00:00.000Z',
    received_at: '2026-12-20T10:00:00.000Z',
  })
})

it('R5: an occurred_at with an offset is stored as the same instant', async () => {
  const { row } = await storedTimes('2026-12-19T14:00:00.000+05:30')
  expect(row?.occurred_at).toBe(Date.parse('2026-12-19T08:30:00.000Z'))
})
