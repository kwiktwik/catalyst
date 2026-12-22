import { afterEach, expect, it, vi } from 'vitest'
import { listChannels } from './channels'
import { track } from './ingest'
import {
  connect,
  connectOk,
  type ProviderReply,
  resendConfig,
  resendError,
  resendHost,
  sendTest,
  startProvider,
} from './provider'
import { emailCases, type MappingCase } from './provider-cases'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  expectedDeliveryId,
  newEventId,
  newSendIngest,
} from './rules'

/**
 * KWIK-1730 T6, T7 and T8 (the Vitest parts): the `email_resend` kind against
 * a fake Resend API. Nothing here reaches Resend.
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

const domainsOk: ProviderReply = {
  status: 200,
  body: {
    object: 'list',
    data: [
      {
        id: 'd91cd9bd-1176-453e-8fc1-35364d380206',
        name: 'mail.example.com',
        status: 'verified',
      },
    ],
  },
}

const message = {
  subject: 'Order {{ event.properties.order_id }} has shipped',
  html: '<p>Hi {{ user.traits.name }}, your note: {{ event.properties.note }}</p>',
  text: 'Hi {{ user.traits.name }}, your note: {{ event.properties.note }}',
}

/** An account, a product and a connected Email channel; the verify call is cleared. */
async function emailSetup() {
  const provider = startProvider()
  provider.on('/domains', domainsOk)
  const ingest = await newSendIngest()
  const channel = await connectOk(
    ingest.session,
    ingest.productId,
    'email_resend',
    resendConfig,
  )
  expect(channel.status).toBe('ok')
  provider.requests.length = 0
  return { ...ingest, provider, channelId: channel.id }
}

it('T6: a key restricted to sending connects (Resend answers GET /domains with restricted_api_key)', async () => {
  const provider = startProvider()
  provider.on(
    '/domains',
    resendError(
      401,
      'restricted_api_key',
      'This API key is restricted to only send emails',
    ),
  )
  const ingest = await newSendIngest()
  const response = await connect(
    ingest.session,
    ingest.productId,
    'email_resend',
    resendConfig,
  )
  expect(response.status).toBe(201)
  const { channel } = (await response.json()) as {
    channel: { status: string }
  }
  expect(channel.status).toBe('ok')
  expect(provider.requests).toHaveLength(1)
  expect(provider.requests[0]?.url).toBe(`${resendHost}domains`)
  expect(provider.requests[0]?.headers.get('authorization')).toBe(
    `Bearer ${resendConfig.api_key}`,
  )
})

it("T6: a wrong key is refused with Resend's message and nothing is saved", async () => {
  const provider = startProvider()
  provider.on(
    '/domains',
    resendError(403, 'invalid_api_key', 'API key is invalid'),
  )
  const ingest = await newSendIngest()
  const response = await connect(
    ingest.session,
    ingest.productId,
    'email_resend',
    { ...resendConfig, api_key: `${resendConfig.api_key.slice(0, -1)}X` },
  )
  expect(response.status).toBe(422)
  const { error } = (await response.json()) as {
    error: { code: string; message: string }
  }
  expect(error.code).toBe('verify_failed')
  expect(error.message).toContain('API key is invalid')
  expect(await listChannels(ingest.session, ingest.productId)).toEqual([])
})

it('T7: a matching event sends one email with the rendered subject, the escaped value in the HTML, and Idempotency-Key equal to the delivery id', async () => {
  const setup = await emailSetup()
  setup.provider.on('/emails', {
    status: 200,
    body: { id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' },
  })
  const rule = await createRuleOk(setup, {
    event_name: 'order_shipped',
    channel_id: setup.channelId,
    message,
  })
  const eventId = newEventId()
  await track(setup, {
    event: 'order_shipped',
    user_id: 'u_ravi',
    event_id: eventId,
    traits: { name: 'Ravi', email: 'ravi@example.com' },
    properties: { order_id: 'A-1042', note: '<b>x</b>' },
  })
  await drainAll(setup)

  const deliveryId = await expectedDeliveryId(rule.id, eventId)
  expect(setup.provider.requests).toHaveLength(1)
  const [request] = setup.provider.requests
  expect(request?.method).toBe('POST')
  expect(request?.url).toBe(`${resendHost}emails`)
  expect(request?.headers.get('authorization')).toBe(
    `Bearer ${resendConfig.api_key}`,
  )
  expect(request?.headers.get('idempotency-key')).toBe(deliveryId)
  expect(request?.json).toEqual({
    from: resendConfig.from,
    to: ['ravi@example.com'],
    subject: 'Order A-1042 has shipped',
    // The unsubscribe footer comes after the rule's own content (KWIK-1731).
    html: expect.stringMatching(
      /^<p>Hi Ravi, your note: &lt;b&gt;x&lt;\/b&gt;<\/p>\n<p /,
    ),
    text: expect.stringMatching(/^Hi Ravi, your note: <b>x<\/b>\n\n/),
    headers: {
      'List-Unsubscribe': expect.stringMatching(/^<https:\/\/.+\/u\/.+>$/),
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  })

  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    id: deliveryId,
    status: 'sent',
    attempts: 1,
    to_address: 'ravi@example.com',
    provider_message_id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794',
  })
})

function replyOf(c: MappingCase): ProviderReply {
  if (c.reply === 'hang') return 'hang'
  return resendError(c.reply.status, c.reply.name ?? '', c.reply.message)
}

it.each(emailCases)(
  'T8: Resend answering $name maps to retryable $retryable, channelBroken $channelBroken',
  { timeout: 20_000 },
  async (c) => {
    const setup = await emailSetup()
    setup.provider.on('/emails', replyOf(c))
    const { result, channel } = await sendTest(
      setup.session,
      setup.productId,
      setup.channelId,
      'ravi@example.com',
      message,
    )
    // One attempt: the adapter does not retry by itself.
    expect(setup.provider.requests).toHaveLength(1)
    if (result.ok) throw new Error('expected a failed send')
    expect(result.retryable).toBe(c.retryable)
    expect(result.channelBroken === true).toBe(c.channelBroken)
    if (c.providerText === null) {
      expect(result.reason).toMatch(/Resend did not answer within/)
    } else {
      expect(`${result.reason}\n${result.detail ?? ''}`).toContain(
        c.providerText,
      )
    }
    expect(channel.status).toBe(c.channelBroken ? 'error' : 'ok')
    if (c.channelBroken) expect(channel.status_reason).toBe(result.reason)
  },
)
