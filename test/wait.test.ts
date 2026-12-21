import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  createRuleOk,
  drainEvents,
  newEventId,
  newWebhookSetup,
  patchRule,
  removeChannel,
  sentBody,
} from './rules'
import {
  clearDeliveries,
  dispatchAt,
  hour,
  minute,
  onlyDelivery,
  receivedAt,
  tickAndDrain,
  tickAt,
  trackOk,
} from './waits'

/** KWIK-1728 T2 (R2) and T4 (R4): a wait is a `scheduled` row the cron sends when it is due. */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A webhook rule on `cart_abandoned` that waits one hour, and one event for it. */
async function waitingDelivery(text = 'Your cart, {{ user.id }}') {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    wait_seconds: 3600,
    message: { text },
  })
  const eventId = await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: newEventId(),
  })
  // A waiting delivery publishes nothing to the sends queue.
  expect(await drainEvents(setup)).toEqual([])
  const received = await receivedAt(setup.productId, eventId)
  return { setup, rule, received, due: received + hour }
}

it('T2: a 1 hour rule is scheduled at received_at + 3600000, a tick at 59 minutes sends nothing, the tick at 60 minutes sends it once', async () => {
  const { setup, received } = await waitingDelivery()

  const waiting = await onlyDelivery(setup.productId)
  expect(waiting).toMatchObject({
    status: 'scheduled',
    attempts: 0,
    due_at: received + 3_600_000,
  })

  // 59 minutes after the event: not due.
  const early = await tickAt(setup, received + 59 * minute)
  expect(early.ids).toEqual([])
  expect(early.result.published).toBe(0)
  expect(setup.receiver.received).toHaveLength(0)
  expect((await onlyDelivery(setup.productId)).status).toBe('scheduled')

  // 60 minutes: due. The tick publishes it and the sends consumer sends it.
  const onTime = await tickAt(setup, received + 60 * minute)
  expect(onTime.ids).toEqual([waiting.id])
  expect((await onlyDelivery(setup.productId)).status).toBe('queued')
  await dispatchAt(setup, onTime.ids, received + 60 * minute)

  expect(setup.receiver.received).toHaveLength(1)
  expect(sentBody(setup.receiver).text).toBe('Your cart, u_1')
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 1,
    sent_at: received + 60 * minute,
  })

  // Later ticks find nothing more.
  expect((await tickAt(setup, received + 2 * hour)).ids).toEqual([])
  expect(setup.receiver.received).toHaveLength(1)
})

it('T4: a rule turned off during the wait ends skipped: rule_off when it fires, and nothing is sent', async () => {
  const { setup, rule, due } = await waitingDelivery()
  expect((await patchRule(setup, rule.id, { enabled: false })).status).toBe(200)

  expect(await tickAndDrain(setup, due)).toHaveLength(1)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'skipped',
    reason: 'rule_off',
  })
  expect(setup.receiver.received).toHaveLength(0)
})

it('T4: a message edited during the wait is sent with the new text', async () => {
  const { setup, rule, due } = await waitingDelivery('Old text')
  const edited = await patchRule(setup, rule.id, {
    message: { text: 'New text for {{ user.id }}' },
  })
  expect(edited.status).toBe(200)

  await tickAndDrain(setup, due)
  expect(setup.receiver.received).toHaveLength(1)
  expect(sentBody(setup.receiver).text).toBe('New text for u_1')
  expect((await onlyDelivery(setup.productId)).status).toBe('sent')
})

it('T4: a channel removed during the wait ends skipped: channel_removed, and nothing is sent', async () => {
  const { setup, due } = await waitingDelivery()
  expect((await removeChannel(setup, setup.channelId)).status).toBe(200)

  await tickAndDrain(setup, due)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'skipped',
    reason: 'channel_removed',
  })
  expect(setup.receiver.received).toHaveLength(0)
})
