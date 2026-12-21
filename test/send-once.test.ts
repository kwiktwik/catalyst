import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { dispatch } from '../src/worker/pipeline'
import { track } from './ingest'
import {
  consumeSends,
  createRuleOk,
  deliveryRows,
  drainAll,
  drainEvents,
  newEventId,
  newWebhookSetup,
  type Setup,
} from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

async function withRule(): Promise<Setup> {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome {{ user.id }}' },
  })
  return setup
}

it('T5: the same event_id posted twice makes one delivery and one request', async () => {
  const setup = await withRule()
  const body = { event: 'signed_up', user_id: 'u_1', event_id: newEventId() }
  expect((await track(setup, body)).status).toBe(202)
  expect((await track(setup, body)).status).toBe(202)

  await drainAll(setup)

  expect(await deliveryRows(setup.productId)).toHaveLength(1)
  expect(setup.receiver.received).toHaveLength(1)
})

it('T5: the sends consumer handed the same message twice, then two copies in one batch, sends once', async () => {
  const setup = await withRule()
  await track(setup, { event: 'signed_up', user_id: 'u_1' })
  const [message] = await drainEvents(setup)
  expect(message).toMatchObject({ type: 'delivery' })

  const first = await consumeSends([message], setup.env)
  const second = await consumeSends([message], setup.env)
  expect(first.retryMessages).toHaveLength(0)
  expect(second.retryMessages).toHaveLength(0)
  expect(setup.receiver.received).toHaveLength(1)

  // A second event, whose one message arrives twice in the same batch.
  await track(setup, { event: 'signed_up', user_id: 'u_2' })
  const [other] = await drainEvents(setup)
  const batch = await consumeSends([other, other], setup.env)
  expect(batch.retryMessages).toHaveLength(0)
  expect(setup.receiver.received).toHaveLength(2)

  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => [row.status, row.attempts])).toEqual([
    ['sent', 1],
    ['sent', 1],
  ])
})

it('T5: two dispatch calls for one id at the same time send once', async () => {
  const setup = await withRule()
  await track(setup, { event: 'signed_up', user_id: 'u_1' })
  const [message] = (await drainEvents(setup)) as Array<{ id: string }>
  const id = message?.id ?? ''

  const now = Date.now()
  await Promise.all([
    dispatch({ ...env, ...setup.env }, id, now),
    dispatch({ ...env, ...setup.env }, id, now),
  ])

  expect(setup.receiver.received).toHaveLength(1)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({ id, status: 'sent', attempts: 1 })
})
