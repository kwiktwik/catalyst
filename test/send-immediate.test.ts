import { afterEach, expect, it, vi } from 'vitest'
import { track } from './ingest'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  expectedDeliveryId,
  newEventId,
  newWebhookSetup,
  sentBody,
} from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('T2: a tracked signed_up with a rule and a webhook makes one delivery, and the receiver gets the rendered text', async () => {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: {
      text: 'Hi {{ user.traits.name }}, welcome to {{ product.name }}! Plan: {{ event.properties.plan }}',
    },
  })
  const eventId = newEventId()
  const before = Date.now()
  const response = await track(setup, {
    event: 'signed_up',
    user_id: 'u_ravi',
    event_id: eventId,
    traits: { name: 'Ravi' },
    properties: { plan: 'pro' },
  })
  expect(response.status).toBe(202)

  const published = await drainAll(setup)
  const id = await expectedDeliveryId(rule.id, eventId)
  expect(published).toEqual([{ type: 'delivery', id }])

  expect(setup.receiver.received).toHaveLength(1)
  const body = sentBody(setup.receiver)
  expect(body.text).toBe('Hi Ravi, welcome to Shop! Plan: pro')
  expect(body.delivery_id).toBe(id)
  expect(body.event).toMatchObject({ event_id: eventId, name: 'signed_up' })
  expect(body.user).toMatchObject({ id: 'u_ravi' })

  const rows = await deliveryRows(setup.productId)
  expect(rows).toHaveLength(1)
  const [row] = rows
  expect(row).toMatchObject({
    id,
    rule_id: rule.id,
    event_id: eventId,
    user_id: 'u_ravi',
    channel_id: setup.channelId,
    status: 'sent',
    reason: null,
    attempts: 1,
  })
  expect(row?.sent_at).toBeGreaterThanOrEqual(before)
  expect(row?.sent_at).toBeLessThanOrEqual(Date.now())
  expect(JSON.parse(row?.rendered ?? '{}')).toEqual({
    text: 'Hi Ravi, welcome to Shop! Plan: pro',
  })
})
