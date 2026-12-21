import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  createRuleOk,
  drainEvents,
  newEventId,
  newWebhookSetup,
  type Setup,
} from './rules'
import {
  clearDeliveries,
  day,
  dispatchAt,
  minute,
  onlyDelivery,
  receivedAt,
  tickAndDrain,
  tickAt,
  trackOk,
} from './waits'

/** KWIK-1728 T5 (R5): the retry ladder is rows with a `due_at`, and it stops after six attempts. */

const ladderMinutes = [1, 5, 30, 120, 360]

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

/** An immediate webhook rule; its first attempt at `received_at`, with the receiver answering `first`. */
async function firstAttempt(setup: Setup) {
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome' },
  })
  const eventId = await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: newEventId(),
  })
  const published = (await drainEvents(setup)) as Array<{ id: string }>
  expect(published).toHaveLength(1)
  const now = await receivedAt(setup.productId, eventId)
  await dispatchAt(
    setup,
    published.map((m) => m.id),
    now,
  )
  return now
}

it('T5: a receiver that answers 503 five times and then 200 is retried 1, 5, 30, 120 and 360 minutes later and ends sent with attempts = 6', async () => {
  const setup = await newWebhookSetup()
  setup.receiver.reply(503)
  let now = await firstAttempt(setup)

  for (const [index, gap] of ladderMinutes.entries()) {
    const attempt = index + 1
    expect(setup.receiver.received).toHaveLength(attempt)
    const row = await onlyDelivery(setup.productId)
    expect(row).toMatchObject({
      status: 'scheduled',
      attempts: attempt,
      due_at: now + gap * minute,
      sent_at: null,
    })
    expect(row.last_error).toContain('503')

    // A tick a millisecond early sends nothing; the tick at due_at sends attempt + 1.
    expect((await tickAt(setup, now + gap * minute - 1)).ids).toEqual([])
    now += gap * minute
    if (attempt === 5) setup.receiver.reply(200)
    expect(await tickAndDrain(setup, now)).toEqual([row.id])
  }

  expect(setup.receiver.received).toHaveLength(6)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 6,
    reason: null,
    last_error: null,
    sent_at: now,
  })
  // All six requests carried the same delivery id as the idempotency key.
  const keys = setup.receiver.received.map((r) =>
    r.headers.get('idempotency-key'),
  )
  expect(new Set(keys)).toEqual(new Set([keys[0]]))
})

it('T5: a receiver that always answers 503 ends failed: retries_exhausted after six requests, and later ticks make no seventh', async () => {
  const setup = await newWebhookSetup()
  setup.receiver.reply(503)
  let now = await firstAttempt(setup)

  for (const gap of ladderMinutes) {
    now += gap * minute
    expect(await tickAndDrain(setup, now)).toHaveLength(1)
  }

  expect(setup.receiver.received).toHaveLength(6)
  const row = await onlyDelivery(setup.productId)
  expect(row).toMatchObject({
    status: 'failed',
    reason: 'retries_exhausted',
    attempts: 6,
    sent_at: null,
  })
  expect(row.last_error).toContain('503')

  for (const later of [now + minute, now + 6 * 60 * minute, now + 7 * day]) {
    expect((await tickAt(setup, later)).ids).toEqual([])
  }
  expect(setup.receiver.received).toHaveLength(6)
  expect((await onlyDelivery(setup.productId)).attempts).toBe(6)
})
