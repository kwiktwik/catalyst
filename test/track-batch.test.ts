import { expect, it } from 'vitest'
import { call } from './api'
import {
  drain,
  eventRows,
  type Ingest,
  newIngest,
  RecordingQueue,
  track,
} from './ingest'

/** `POST /v1/track/batch` (docs/EVENTS.md). */

const batch = (ingest: Ingest, body: unknown, env = ingest.env) =>
  call('POST', '/v1/track/batch', {
    env,
    headers: { authorization: `Bearer ${ingest.key}` },
    body,
  })

type Answer = {
  accepted: number
  refused: number
  results: {
    ok: boolean
    event_id?: string
    error?: { code: string; message: string }
  }[]
}

const paid = (n: number | string) => ({
  event: 'order_paid',
  user_id: `u_${n}`,
  event_id: `paid:${n}`,
})

it('answers each event by itself, and a bad one keeps no other out', async () => {
  const ingest = await newIngest()
  const response = await batch(ingest, {
    events: [
      { ...paid(1), properties: { total: 5 }, traits: { plan: 'pro' } },
      { event: 'order_paid', event_id: 'paid:bad' },
      { ...paid('big'), properties: { note: 'x'.repeat(33 * 1024) } },
      'no event',
      { event: 'order_paid', user_id: 'u_2' },
    ],
  })
  expect(response.status).toBe(202)
  const answer = (await response.json()) as Answer
  expect(answer).toMatchObject({
    ok: true,
    accepted: 2,
    refused: 3,
    results: [
      { ok: true, event_id: 'paid:1' },
      {
        ok: false,
        event_id: 'paid:bad',
        error: {
          code: 'invalid_body',
          message: '"user_id" must be a string of 1 to 200 characters.',
        },
      },
      { ok: false, event_id: 'paid:big', error: { code: 'body_too_large' } },
      { ok: false, error: { code: 'invalid_body' } },
      { ok: true, event_id: expect.any(String) },
    ],
  })
  await drain(ingest)
  const rows = await eventRows(ingest.productId)
  expect(rows.map((row) => row.event_id).sort()).toEqual(
    ['paid:1', answer.results[4]?.event_id].sort(),
  )
  // As one sent alone.
  await track(ingest, { ...paid(3), properties: { total: 5 } })
  await drain(ingest)
  const [first, , alone] = await eventRows(ingest.productId)
  expect(first?.properties).toBe(alone?.properties)
})

it('stores the same event id once, inside one call and across calls', async () => {
  const ingest = await newIngest()
  for (const events of [
    [paid(1), paid(2), paid(1)],
    [paid(2), paid(3)],
  ]) {
    const response = await batch(ingest, { events })
    expect(((await response.json()) as Answer).accepted).toBe(events.length)
  }
  await track(ingest, paid(3))
  await drain(ingest)
  const rows = await eventRows(ingest.productId)
  expect(rows.map((row) => row.event_id)).toEqual([
    'paid:1',
    'paid:2',
    'paid:3',
  ])
})

it('takes 100 events in their order, and nothing of 101 or of none', async () => {
  const ingest = await newIngest()
  const events = (n: number) => Array.from({ length: n }, (_, i) => paid(i))
  for (const body of [
    { events: events(101) },
    { events: [] },
    { events: paid(1) },
    [paid(1)],
  ]) {
    const response = await batch(ingest, body)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_body' },
    })
  }
  expect(ingest.queue.sent).toEqual([])
  expect((await batch(ingest, { events: events(100) })).status).toBe(202)
  const sent = ingest.queue.sent as { event_id: string; occurred_at: number }[]
  expect(sent.map((one) => one.event_id)).toEqual(
    events(100).map((one) => one.event_id),
  )
  const times = sent.map((one) => one.occurred_at)
  expect(new Set(times).size).toBe(100)
  expect(times).toEqual([...times].sort((a, b) => a - b))
  expect(times.at(-1)).toBeLessThanOrEqual(Date.now())
})

it('refuses a body over 1 MB and a wrong key', async () => {
  const ingest = await newIngest()
  const events = Array.from({ length: 40 }, (_, i) => ({
    ...paid(i),
    properties: { note: 'x'.repeat(30 * 1024) },
  }))
  expect((await batch(ingest, { events })).status).toBe(413)
  const wrong = { ...ingest, key: `ck_${'A'.repeat(43)}` }
  expect((await batch(wrong, { events: [paid(1)] })).status).toBe(401)
})

it('says which events the queue refused, and 503 when it took none', async () => {
  const ingest = await newIngest()
  let calls = 0
  /** Takes the first part only; the real queue takes 256 KB in one call. */
  class Flaky extends RecordingQueue {
    override async sendBatch(messages: Iterable<{ body: unknown }>) {
      calls++
      const list = [...messages]
      expect(JSON.stringify(list).length).toBeLessThan(256 * 1024)
      if (calls > 1) throw new Error('Queue is overloaded')
      await super.sendBatch(list)
    }
  }
  const queue = new Flaky()
  const env = { ...ingest.env, EVENTS: queue as unknown as Queue }
  const events = Array.from({ length: 12 }, (_, i) => ({
    ...paid(i),
    properties: { note: 'x'.repeat(30 * 1024) },
  }))
  const response = await batch(ingest, { events }, env)
  expect(response.status).toBe(202)
  const { accepted, results } = (await response.json()) as Answer
  expect(accepted).toBe(queue.sent.length)
  expect(accepted).toBeGreaterThan(0)
  expect(results.at(-1)).toMatchObject({
    ok: false,
    event_id: 'paid:11',
    error: { code: 'queue_unavailable' },
  })
  expect((await batch(ingest, { events: [paid(1)] }, env)).status).toBe(503)
})
