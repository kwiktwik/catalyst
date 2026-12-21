import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { eventRows, track } from './ingest'
import {
  createRuleOk,
  deleteRule,
  deliveryRows,
  drainAll,
  drainEvents,
  expectedDeliveryId,
  newEventId,
  newWebhookSetup,
  sentBody,
} from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

it("T6: one event matching two rules makes two deliveries with different ids and two requests; an off, a deleted and another product's rule make none", async () => {
  // Another product, with its own rule on the same event name.
  const other = await newWebhookSetup()
  const otherRule = await createRuleOk(other, {
    event_name: 'signed_up',
    channel_id: other.channelId,
    message: { text: 'other product' },
  })

  const setup = await newWebhookSetup()
  const first = await createRuleOk(setup, {
    name: 'First',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'first' },
  })
  const second = await createRuleOk(setup, {
    name: 'Second',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'second' },
  })
  const off = await createRuleOk(setup, {
    name: 'Off',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'off' },
    enabled: false,
  })
  const deleted = await createRuleOk(setup, {
    name: 'Deleted',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'deleted' },
  })
  expect((await deleteRule(setup, deleted.id)).status).toBe(200)

  const eventId = newEventId()
  await track(setup, { event: 'signed_up', user_id: 'u_1', event_id: eventId })
  await drainAll(setup)

  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => row.rule_id).sort()).toEqual(
    [first.id, second.id].sort(),
  )
  expect(new Set(rows.map((row) => row.id)).size).toBe(2)
  expect(rows.map((row) => row.id).sort()).toEqual(
    [
      await expectedDeliveryId(first.id, eventId),
      await expectedDeliveryId(second.id, eventId),
    ].sort(),
  )
  expect(rows.every((row) => row.status === 'sent')).toBe(true)

  expect(setup.receiver.received).toHaveLength(2)
  const texts = [sentBody(setup.receiver, 0), sentBody(setup.receiver, 1)]
    .map((body) => body.text)
    .sort()
  expect(texts).toEqual(['first', 'second'])
  const ids = setup.receiver.received.map((r) =>
    r.headers.get('idempotency-key'),
  )
  expect(new Set(ids).size).toBe(2)

  for (const ruleId of [off.id, deleted.id, otherRule.id]) {
    expect(rows.some((row) => row.rule_id === ruleId)).toBe(false)
  }
  expect(await deliveryRows(other.productId)).toHaveLength(0)
})

it('T10: an event 25 hours old is stored and listed and makes no delivery; one 23 hours old does', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome' },
  })
  const hour = 60 * 60 * 1000
  const oldId = newEventId()
  const recentId = newEventId()

  await track(setup, {
    event: 'signed_up',
    user_id: 'u_old',
    event_id: oldId,
    occurred_at: new Date(Date.now() - 25 * hour).toISOString(),
  })
  expect(await drainEvents(setup)).toEqual([])
  expect((await eventRows(setup.productId)).map((row) => row.event_id)).toEqual(
    [oldId],
  )
  const listed = await call('GET', `/api/products/${setup.productId}/events`, {
    session: setup.session,
  })
  expect(listed.status).toBe(200)
  const { events } = (await listed.json()) as {
    events: Array<{ event_id: string }>
  }
  expect(events.map((event) => event.event_id)).toEqual([oldId])
  expect(await deliveryRows(setup.productId)).toHaveLength(0)

  await track(setup, {
    event: 'signed_up',
    user_id: 'u_recent',
    event_id: recentId,
    occurred_at: new Date(Date.now() - 23 * hour).toISOString(),
  })
  await drainAll(setup)
  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => [row.event_id, row.status])).toEqual([
    [recentId, 'sent'],
  ])
  expect(setup.receiver.received).toHaveLength(1)
})
