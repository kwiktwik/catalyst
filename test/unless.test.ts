import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRuleOk, drainEvents, newEventId, newWebhookSetup } from './rules'
import {
  agoIso,
  clearDeliveries,
  hour,
  minute,
  onlyDelivery,
  receivedAt,
  tickAndDrain,
  trackOk,
} from './waits'

/**
 * KWIK-1728 T3 (R3): "unless" is read from `events` when the delivery fires.
 * The rule waits one hour on `cart_abandoned`, unless `order_paid`.
 */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

async function unlessSetup() {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    unless_event: 'order_paid',
    message: { text: 'Come back' },
  })
  return setup
}

type Setup = Awaited<ReturnType<typeof unlessSetup>>

function trigger(setup: Setup, occurredAgoMs: number, userId = 'u_1') {
  return trackOk(setup, {
    event: 'cart_abandoned',
    user_id: userId,
    event_id: newEventId(),
    occurred_at: agoIso(occurredAgoMs),
  })
}

function paid(setup: Setup, occurredAgoMs: number, userId = 'u_1') {
  return trackOk(setup, {
    event: 'order_paid',
    user_id: userId,
    event_id: newEventId(),
    occurred_at: agoIso(occurredAgoMs),
  })
}

/** Stores every tracked event, then runs the first tick at or after the delivery's `due_at`. */
async function fire(setup: Setup, triggerId: string) {
  expect(await drainEvents(setup)).toEqual([])
  const due = (await receivedAt(setup.productId, triggerId)) + hour
  expect((await onlyDelivery(setup.productId)).due_at).toBe(due)
  await tickAndDrain(setup, due)
  return onlyDelivery(setup.productId)
}

it('T3a: the unless event after the trigger skips the delivery with unless_event_happened, and nothing is sent', async () => {
  const setup = await unlessSetup()
  const triggerId = await trigger(setup, 30 * minute)
  await paid(setup, 20 * minute)

  expect(await fire(setup, triggerId)).toMatchObject({
    status: 'skipped',
    reason: 'unless_event_happened',
  })
  expect(setup.receiver.received).toHaveLength(0)
})

it('T3b: the unless event before the trigger does not stop it: sent', async () => {
  const setup = await unlessSetup()
  await paid(setup, 40 * minute)
  const triggerId = await trigger(setup, 30 * minute)

  expect((await fire(setup, triggerId)).status).toBe('sent')
  expect(setup.receiver.received).toHaveLength(1)
})

it('T3c: the unless event from another user does not stop it: sent', async () => {
  const setup = await unlessSetup()
  const triggerId = await trigger(setup, 30 * minute, 'u_1')
  await paid(setup, 20 * minute, 'u_2')

  expect((await fire(setup, triggerId)).status).toBe('sent')
  expect(setup.receiver.received).toHaveLength(1)
})

it('T3d: the unless event received first but with a later occurred_at still skips it', async () => {
  const setup = await unlessSetup()
  // order_paid reaches Catalyst and is stored before the trigger even arrives.
  await paid(setup, 20 * minute)
  expect(await drainEvents(setup)).toEqual([])
  const triggerId = await trigger(setup, 30 * minute)

  expect(await fire(setup, triggerId)).toMatchObject({
    status: 'skipped',
    reason: 'unless_event_happened',
  })
  expect(setup.receiver.received).toHaveLength(0)
})
