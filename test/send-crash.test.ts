import { afterEach, expect, it, vi } from 'vitest'
import { consume, track } from './ingest'
import {
  consumeSends,
  createRuleOk,
  deliveryRows,
  newWebhookSetup,
} from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('T12: a publish to catalyst-sends that throws after the delivery row is written is retried, and one request arrives', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome {{ user.id }}' },
  })
  await track(setup, { event: 'signed_up', user_id: 'u_1' })
  const [eventBody] = setup.queue.take()

  // The first publish dies, as if the Worker crashed between the two writes.
  const sendBatch = vi
    .spyOn(setup.sends, 'sendBatch')
    .mockRejectedValueOnce(new Error('queue unavailable'))

  const first = await consume([eventBody], setup.env)
  expect(first.result.retryMessages.map((m) => m.msgId)).toEqual(first.ids)
  expect(first.result.explicitAcks).toEqual([])
  const [inserted] = await deliveryRows(setup.productId)
  expect(inserted?.status).toBe('queued')
  expect(setup.sends.take()).toEqual([])
  expect(setup.receiver.received).toHaveLength(0)

  // Cloudflare redelivers the event message.
  const retry = await consume([eventBody], setup.env)
  expect(retry.result.retryMessages).toEqual([])
  expect(retry.result.explicitAcks).toEqual(retry.ids)
  expect(sendBatch).toHaveBeenCalledTimes(2)
  const published = setup.sends.take()
  expect(published).toEqual([{ type: 'delivery', id: inserted?.id }])

  await consumeSends(published, setup.env)
  expect(setup.receiver.received).toHaveLength(1)
  const rows = await deliveryRows(setup.productId)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ status: 'sent', attempts: 1 })
})
