import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerChannel } from '../src/worker/channels'
import { dispatch } from '../src/worker/pipeline/dispatch'
import {
  fakeIdempotentChannel,
  fakeProvider,
} from './fixtures/fake-idempotent-channel'
import {
  consumeSends,
  createRuleOk,
  drainEvents,
  newEventId,
  newWebhookSetup,
} from './rules'
import {
  clearDeliveries,
  connectKind,
  dispatchAt,
  minute,
  onlyDelivery,
  receivedAt,
  tickAt,
  trackOk,
} from './waits'

/**
 * KWIK-1728 T10: the crash the design names (PRD section 6, "Why the same
 * event never sends twice", last row). The provider accepted the message and
 * the Worker died before `sent` was stored.
 */

registerChannel(fakeIdempotentChannel)

beforeEach(async () => {
  await clearDeliveries()
  fakeProvider.reset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** `env` whose D1 `batch` throws once, the first time it is called after the provider was called. */
function dbFailingOnceAfterSend(env: Cloudflare.Env): {
  env: Cloudflare.Env
  thrown: () => number
} {
  let thrown = 0
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (thrown === 0 && fakeProvider.calls.length > 0) {
            thrown++
            throw new Error('D1_ERROR: Network connection lost.')
          }
          return target.batch(statements)
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { env: { ...env, DB: db }, thrown: () => thrown }
}

it('T10: send succeeds and the write of sent throws once: after the lease the row is retried with the same delivery id as the idempotency key, ends sent, and the provider holds one message', async () => {
  const setup = await newWebhookSetup()
  const channelId = await connectKind(setup, 'fake_idem', 'Idempotent fake')
  await createRuleOk(setup, {
    event_name: 'order_paid',
    channel_id: channelId,
    message: { text: 'Thanks {{ user.id }}' },
  })
  const eventId = await trackOk(setup, {
    event: 'order_paid',
    user_id: 'u_1',
    event_id: newEventId(),
    traits: { fake_id: 'f_1' },
  })
  const [published] = (await drainEvents(setup)) as Array<{ id: string }>
  const id = published?.id as string
  const t0 = await receivedAt(setup.productId, eventId)

  // The provider accepts; storing `sent` fails.
  const crashing = dbFailingOnceAfterSend(setup.env)
  await expect(dispatch(crashing.env, id, t0)).rejects.toThrow(
    'Network connection lost',
  )
  expect(crashing.thrown()).toBe(1)
  expect(fakeProvider.calls).toEqual([id])
  const stuck = await onlyDelivery(setup.productId)
  expect(stuck).toMatchObject({
    status: 'sending',
    attempts: 1,
    lease_until: t0 + 2 * minute,
  })

  // The sends queue redelivers the message: the claim lets nothing through.
  await consumeSends([{ type: 'delivery', id }], setup.env)
  expect(fakeProvider.calls).toEqual([id])

  // The lease has not run out yet at its own end.
  expect((await tickAt(setup, t0 + 2 * minute)).ids).toEqual([])

  // After it, the cron puts the row back and sends it again.
  const after = t0 + 2 * minute + 1
  const { result, ids } = await tickAt(setup, after)
  expect(result).toMatchObject({ retried: 1, published: 1 })
  expect(ids).toEqual([id])
  await dispatchAt(setup, ids, after)

  // Both calls carried the delivery id as the idempotency key; the provider kept one message.
  expect(fakeProvider.calls).toEqual([id, id])
  expect([...fakeProvider.messages.keys()]).toEqual([id])
  const done = await onlyDelivery(setup.productId)
  expect(done).toMatchObject({
    status: 'sent',
    attempts: 2,
    provider_message_id: fakeProvider.messages.get(id)?.providerMessageId,
    sent_at: after,
  })
})
