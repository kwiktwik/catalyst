import { afterEach, expect, it, vi } from 'vitest'
import { track } from './ingest'
import {
  connectOk,
  graphHost,
  metaError,
  metaPhoneNumber,
  metaSent,
  type ProviderReply,
  sendTest,
  startProvider,
  whatsappConfig,
} from './provider'
import { type MappingCase, whatsappCases } from './provider-cases'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  expectedDeliveryId,
  newEventId,
  newSendIngest,
} from './rules'

/**
 * KWIK-1730 T4 and T5: the `whatsapp_cloud` kind against a fake Graph API.
 * Nothing here reaches Meta.
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

const template = {
  template_name: 'order_shipped',
  language: 'en_US',
  body_params: ['{{ user.traits.name }}', '{{ event.properties.order_id }}'],
}

/** An account, a product and a connected WhatsApp channel; the verify call is cleared. */
async function whatsappSetup() {
  const provider = startProvider()
  provider.on(`/${whatsappConfig.phone_number_id}`, metaPhoneNumber)
  const ingest = await newSendIngest()
  const channel = await connectOk(
    ingest.session,
    ingest.productId,
    'whatsapp_cloud',
    whatsappConfig,
  )
  expect(channel.status).toBe('ok')
  provider.requests.length = 0
  return { ...ingest, provider, channelId: channel.id }
}

function messagesUrl() {
  return `${graphHost}v26.0/${whatsappConfig.phone_number_id}/messages`
}

it('T4: +91 98000-00000 reaches the Graph API as 919800000000, with the template and the body parameters from the event', async () => {
  const setup = await whatsappSetup()
  setup.provider.on('/messages', metaSent('wamid.HBgMOTE5ODAwMDAwMDAwFQIAERgS'))
  const rule = await createRuleOk(setup, {
    event_name: 'order_shipped',
    channel_id: setup.channelId,
    message: template,
  })
  const eventId = newEventId()
  const response = await track(setup, {
    event: 'order_shipped',
    user_id: 'u_asha',
    event_id: eventId,
    traits: { name: 'Asha', phone: '+91 98000-00000' },
    properties: { order_id: 'A-1042' },
  })
  expect(response.status).toBe(202)
  await drainAll(setup)

  expect(setup.provider.requests).toHaveLength(1)
  const [request] = setup.provider.requests
  expect(request?.method).toBe('POST')
  expect(request?.url).toBe(messagesUrl())
  expect(request?.headers.get('authorization')).toBe(
    `Bearer ${whatsappConfig.access_token}`,
  )
  expect(request?.json).toEqual({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '919800000000',
    type: 'template',
    template: {
      name: 'order_shipped',
      language: { code: 'en_US' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Asha' },
            { type: 'text', text: 'A-1042' },
          ],
        },
      ],
    },
  })

  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    id: await expectedDeliveryId(rule.id, eventId),
    status: 'sent',
    reason: null,
    attempts: 1,
    to_address: '+91 98000-00000',
    provider_message_id: 'wamid.HBgMOTE5ODAwMDAwMDAwFQIAERgS',
  })
})

it('T4: hello_world, a template with no variables, is sent with no components', async () => {
  const setup = await whatsappSetup()
  setup.provider.on('/messages', metaSent('wamid.hello'))
  const { result } = await sendTest(
    setup.session,
    setup.productId,
    setup.channelId,
    '919800000000',
    { template_name: 'hello_world', language: 'en_US', body_params: [] },
  )
  expect(result).toEqual({ ok: true, providerMessageId: 'wamid.hello' })
  expect(setup.provider.requests[0]?.json?.template).toEqual({
    name: 'hello_world',
    language: { code: 'en_US' },
  })
})

it.each([
  ['12345', 'fewer than 8 digits'],
  ['+1 234 567 890 123 456', 'a 16-digit number'],
])('T4: %s (%s) gives invalid_address and no call to Meta', async (to) => {
  const setup = await whatsappSetup()
  setup.provider.on('/messages', metaSent('wamid.never'))
  const { result } = await sendTest(
    setup.session,
    setup.productId,
    setup.channelId,
    to,
    template,
  )
  expect(result).toMatchObject({
    ok: false,
    retryable: false,
    reason: 'invalid_address',
  })
  expect(setup.provider.requests).toHaveLength(0)
})

it('T4: a 16-digit phone on a profile ends failed: invalid_address through the pipeline, with no call to Meta', async () => {
  const setup = await whatsappSetup()
  setup.provider.on('/messages', metaSent('wamid.never'))
  await createRuleOk(setup, {
    event_name: 'order_shipped',
    channel_id: setup.channelId,
    message: template,
  })
  await track(setup, {
    event: 'order_shipped',
    user_id: 'u_long',
    event_id: newEventId(),
    traits: { name: 'Long', phone: '1234567890123456' },
    properties: { order_id: 'A-1' },
  })
  await drainAll(setup)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({ status: 'failed', reason: 'invalid_address' })
  expect(setup.provider.requests).toHaveLength(0)
})

it('T4: a profile with no phone gives skipped: no_address and no call to Meta', async () => {
  const setup = await whatsappSetup()
  setup.provider.on('/messages', metaSent('wamid.never'))
  await createRuleOk(setup, {
    event_name: 'order_shipped',
    channel_id: setup.channelId,
    message: template,
  })
  await track(setup, {
    event: 'order_shipped',
    user_id: 'u_nophone',
    event_id: newEventId(),
    traits: { name: 'Mira', email: 'mira@example.com' },
    properties: { order_id: 'A-2' },
  })
  await drainAll(setup)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    status: 'skipped',
    reason: 'no_address',
    last_error: 'phone',
  })
  expect(setup.provider.requests).toHaveLength(0)
})

function replyOf(c: MappingCase): ProviderReply {
  if (c.reply === 'hang') return 'hang'
  return metaError(
    c.reply.status,
    c.reply.code,
    c.reply.message,
    c.reply.details,
  )
}

it.each(whatsappCases)(
  'T5: Meta answering $name maps to retryable $retryable, channelBroken $channelBroken',
  { timeout: 20_000 },
  async (c) => {
    const setup = await whatsappSetup()
    setup.provider.on('/messages', replyOf(c))
    const { result, channel } = await sendTest(
      setup.session,
      setup.productId,
      setup.channelId,
      '+91 98000-00000',
      template,
    )
    // One attempt: the adapter does not retry by itself.
    expect(setup.provider.requests).toHaveLength(1)
    if (result.ok) throw new Error('expected a failed send')
    expect(result.retryable).toBe(c.retryable)
    expect(result.channelBroken === true).toBe(c.channelBroken)
    if (c.providerText === null) {
      expect(result.reason).toMatch(/Meta did not answer within/)
    } else {
      expect(`${result.reason}\n${result.detail ?? ''}`).toContain(
        c.providerText,
      )
    }
    // A broken channel reads `error` with the reason; any other failure leaves it `ok`.
    expect(channel.status).toBe(c.channelBroken ? 'error' : 'ok')
    if (c.channelBroken) expect(channel.status_reason).toBe(result.reason)
  },
)
