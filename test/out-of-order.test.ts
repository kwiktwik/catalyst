import { expect, it } from 'vitest'
import { consume, eventRows, newIngest, readUser, track } from './ingest'

const earlier = '2026-12-20T09:00:00.000Z'
const later = '2026-12-20T09:05:00.000Z'

async function sendBoth(ingest: Awaited<ReturnType<typeof newIngest>>) {
  await track(ingest, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'first',
    occurred_at: earlier,
    traits: { email: 'asha@example.com', plan: 'free' },
  })
  await track(ingest, {
    event: 'phone_added',
    user_id: 'u_1',
    event_id: 'second',
    occurred_at: later,
    traits: { phone: '+919800000000' },
  })
  const [first, second] = ingest.queue.take()
  return { first, second }
}

it('events consumed in the reverse of their occurred_at order keep their own times, and the trait merge ends the same', async () => {
  const reversed = await newIngest()
  const r = await sendBoth(reversed)
  // Two deliveries, the later event first.
  await consume([r.second])
  await consume([r.first])

  const inOrder = await newIngest()
  const o = await sendBoth(inOrder)
  await consume([o.first, o.second])

  const rows = await eventRows(reversed.productId)
  const times = Object.fromEntries(
    rows.map((row) => [row.event_id, row.occurred_at]),
  )
  expect(times).toEqual({
    first: Date.parse(earlier),
    second: Date.parse(later),
  })

  const expectedTraits = {
    email: 'asha@example.com',
    plan: 'free',
    phone: '+919800000000',
  }
  expect((await readUser(reversed, 'u_1')).profile?.traits).toEqual(
    expectedTraits,
  )
  expect((await readUser(inOrder, 'u_1')).profile?.traits).toEqual(
    expectedTraits,
  )
})

it('the reversed pair in one batch stores both with their own times', async () => {
  const ingest = await newIngest()
  const { first, second } = await sendBoth(ingest)
  const { ids, result } = await consume([second, first])
  expect(result.explicitAcks).toEqual(ids)
  const user = await readUser(ingest, 'u_1')
  expect(
    Object.fromEntries(user.events.map((e) => [e.event_id, e.occurred_at])),
  ).toEqual({ first: earlier, second: later })
})
