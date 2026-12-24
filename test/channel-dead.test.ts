import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { listChannels } from './channels'
import { track } from './ingest'
import {
  connectOk,
  metaError,
  metaPhoneNumber,
  startProvider,
  whatsappConfig,
} from './provider'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  expectedDeliveryId,
  newEventId,
  newSendIngest,
} from './rules'

/**
 * KWIK-1730 T12: a dead channel is visible. An event for a WhatsApp rule
 * whose token has expired goes through `/v1/track`, the events consumer and
 * the sends consumer against a fake Graph API that answers code 190.
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

const expired =
  'Error validating access token: Session has expired on Sunday, 20-Dec-26 10:00:00 PST. The current time is Monday, 21-Dec-26 03:00:00 PST.'

it('T12: an expired token (code 190) ends the delivery failed, turns the channel to error with the reason, and Activity names the problem', async () => {
  const provider = startProvider()
  provider.on(`/${whatsappConfig.phone_number_id}`, metaPhoneNumber)
  const setup = await newSendIngest()
  const channel = await connectOk(
    setup.session,
    setup.productId,
    'whatsapp_cloud',
    whatsappConfig,
  )
  expect(channel.status).toBe('ok')

  // The token expires after the channel was connected.
  provider.on('/messages', metaError(401, 190, expired))
  const rule = await createRuleOk(setup, {
    event_name: 'order_shipped',
    channel_id: channel.id,
    message: {
      template_name: 'order_shipped',
      language: 'en_US',
      body_params: ['{{ event.properties.order_id }}'],
    },
  })
  const eventId = newEventId()
  const response = await track(setup, {
    event: 'order_shipped',
    user_id: 'u_dead',
    event_id: eventId,
    traits: { phone: '+91 98000-00000' },
    properties: { order_id: 'A-7' },
  })
  expect(response.status).toBe(202)
  await drainAll(setup)

  // One call to Meta, and the delivery is failed, not scheduled for a retry.
  expect(
    provider.requests.filter((r) => r.url.endsWith('/messages')),
  ).toHaveLength(1)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    id: await expectedDeliveryId(rule.id, eventId),
    status: 'failed',
    reason: expired,
    attempts: 1,
  })

  // The Channels screen reads `error` with Meta's sentence.
  const [listed] = await listChannels(setup.session, setup.productId)
  expect(listed).toMatchObject({
    id: channel.id,
    status: 'error',
    status_reason: expired,
  })

  // The Messages screen's list: its sentence for a reason that is not a code
  // is the reason itself (reasonSentence, src/client/pages/Messages.tsx).
  const activity = await call(
    'GET',
    `/api/products/${setup.productId}/deliveries`,
    { session: setup.session },
  )
  expect(activity.status).toBe(200)
  const { deliveries } = (await activity.json()) as {
    deliveries: Array<{
      id: string
      status: string
      reason: string | null
      channel_name: string | null
    }>
  }
  expect(deliveries).toHaveLength(1)
  expect(deliveries[0]).toMatchObject({
    status: 'failed',
    reason: expired,
    channel_name: 'WhatsApp',
  })
  expect(deliveries[0]?.reason).toMatch(/access token/i)
})
