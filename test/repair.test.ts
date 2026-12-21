import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerChannel } from '../src/worker/channels'
import { fakeCalls } from './fixtures/fake-channel'
import {
  fakeIdempotentChannel,
  fakeProvider,
} from './fixtures/fake-idempotent-channel'
import {
  createRuleOk,
  drainEvents,
  newEventId,
  newWebhookSetup,
  type Setup,
} from './rules'
import {
  clearDeliveries,
  connectKind,
  day,
  dispatchAt,
  minute,
  onlyDelivery,
  receivedAt,
  setDelivery,
  tickAndDrain,
  tickAt,
  trackOk,
} from './waits'

/**
 * KWIK-1728 T6 (R6): the cron repairs rows whose lease ran out. `fake` is
 * the kind that is not idempotent, `fake_idem` the one that is.
 */

registerChannel(fakeIdempotentChannel)

beforeEach(async () => {
  await clearDeliveries()
  fakeCalls.length = 0
  fakeProvider.reset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * An immediate rule on `channelId`, one event for it, and the published
 * sends message thrown away, as if the Worker died after the insert.
 * Returns the delivery id and when the event was received.
 */
async function lostDelivery(setup: Setup, channelId: string, message: object) {
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: channelId,
    message: message as Record<string, unknown>,
  })
  const eventId = await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: newEventId(),
    traits: { fake_id: 'f_1' },
  })
  const published = (await drainEvents(setup)) as Array<{ id: string }>
  expect(published).toHaveLength(1)
  const row = await onlyDelivery(setup.productId)
  expect(row.status).toBe('queued')
  return { id: row.id, at: await receivedAt(setup.productId, eventId) }
}

function fakeSends() {
  return fakeCalls.filter((call) => call.type === 'send')
}

it('T6: a queued row whose lease is in the past goes back to scheduled, and the tick sends it', async () => {
  const setup = await newWebhookSetup()
  const { id, at } = await lostDelivery(setup, setup.channelId, {
    text: 'Welcome',
  })
  const now = at + 20 * minute
  await setDelivery(id, { lease_until: now - minute })

  const { result, ids } = await tickAt(setup, now)
  expect(result).toMatchObject({ requeued: 1, published: 1 })
  expect(ids).toEqual([id])
  await dispatchAt(setup, ids, now)

  expect(setup.receiver.received).toHaveLength(1)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 1,
  })
})

it('T6: a sending row whose lease is in the past on the idempotent kind is retried and ends sent', async () => {
  const setup = await newWebhookSetup()
  const channelId = await connectKind(setup, 'fake_idem', 'Idempotent fake')
  const { id, at } = await lostDelivery(setup, channelId, { text: 'Hi' })
  const now = at + 20 * minute
  // Claimed by a consumer that died before it wrote a result.
  await setDelivery(id, {
    status: 'sending',
    attempts: 1,
    lease_until: now - minute,
  })

  const tickResult = await tickAt(setup, now)
  expect(tickResult.result).toMatchObject({ retried: 1, published: 1 })
  expect(tickResult.ids).toEqual([id])
  await dispatchAt(setup, tickResult.ids, now)

  expect(fakeProvider.calls).toEqual([id])
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 2,
    to_address: 'f_1',
  })
})

it('T6: a sending row whose lease is in the past on the kind that is not idempotent ends failed: outcome_unknown, and send is not called again', async () => {
  const setup = await newWebhookSetup()
  const channelId = await connectKind(setup, 'fake', 'Plain fake')
  fakeCalls.length = 0
  const { id, at } = await lostDelivery(setup, channelId, { outcome: 'sent' })
  const now = at + 20 * minute
  await setDelivery(id, {
    status: 'sending',
    attempts: 1,
    lease_until: now - minute,
  })

  const { result, ids } = await tickAt(setup, now)
  expect(result).toMatchObject({ retried: 0, ended: 1, published: 0 })
  expect(ids).toEqual([])
  const row = await onlyDelivery(setup.productId)
  expect(row).toMatchObject({
    status: 'failed',
    reason: 'outcome_unknown',
    attempts: 1,
  })
  expect(row.last_error).toBeTruthy()

  for (const later of [now + minute, now + day]) {
    expect(await tickAndDrain(setup, later)).toEqual([])
  }
  expect(fakeSends()).toHaveLength(0)
  expect((await onlyDelivery(setup.productId)).status).toBe('failed')
})
