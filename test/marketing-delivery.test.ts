import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import {
  callback,
  change,
  config,
  connect,
  newWhatsApp,
  seconds,
  startGraph,
  type WhatsApp,
} from './graph'
import { consumeSends, createRuleOk, drainAll, newSendIngest } from './rules'
import { identifyOk } from './unsubscribe'
import { trackOk } from './waits'

/** "Marketing delivery" of a WhatsApp channel (docs/CHANNELS.md): Meta's Marketing Messages API. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const marketing = {
  template_name: 'big_sale',
  language: 'en',
  body_params: [],
}
const utility = {
  template_name: 'big_sale_receipt',
  language: 'en',
  body_params: [],
}
const templates = [
  { ...marketing, category: 'MARKETING' },
  { ...utility, category: 'UTILITY' },
].map(({ template_name, language, category }) => ({
  name: template_name,
  language,
  category,
  status: 'APPROVED',
  components: [{ type: 'BODY', text: 'Hello' }],
}))

const on = { ...config, marketing_delivery: 'on' }

/** One message through the channel, and the last part of each address it was posted to. */
async function sendOne(
  setup: WhatsApp,
  message: Record<string, unknown> = marketing,
) {
  const name = `event_${crypto.randomUUID()}`
  await createRuleOk(setup, {
    event_name: name,
    channel_id: setup.channelId,
    message,
  })
  await identifyOk(setup, 'u_1', { phone: '919800000000' })
  setup.graph.urls.length = 0
  setup.graph.sends.length = 0
  await trackOk(setup, { event: name, user_id: 'u_1' })
  await drainAll(setup)
  return setup.graph.urls
    .map((url) => new URL(url).pathname.split('/').at(-1))
    .filter((last) => last?.endsWith('messages'))
}

async function newSetup(values: Record<string, unknown> = on) {
  const setup = await newWhatsApp(values)
  setup.graph.templates = templates
  return setup
}

/** The latest message as the Messages screen gets it. */
async function latest(setup: WhatsApp) {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/deliveries`,
    { session: setup.session },
  )
  const { deliveries } = (await response.json()) as {
    deliveries: Record<string, unknown>[]
  }
  return deliveries[0]
}

it('sends a marketing template through the Marketing Messages API with the same body, and says so', async () => {
  const setup = await newSetup()
  expect(await sendOne(setup)).toEqual(['marketing_messages'])
  expect(setup.graph.sends).toEqual([
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919800000000',
      type: 'template',
      template: { name: 'big_sale', language: { code: 'en' } },
    },
  ])
  expect(await latest(setup)).toMatchObject({
    status: 'sent',
    provider_message_id: 'wamid.1',
    route: 'marketing_messages',
    route_label: 'Marketing Messages API',
  })
})

it('sends other categories the normal way', async () => {
  const setup = await newSetup()
  expect(await sendOne(setup, utility)).toEqual(['messages'])
  expect(await latest(setup)).toMatchObject({
    status: 'sent',
    route: 'messages',
  })
})

it('sends everything the normal way, with no other call, while it is off', async () => {
  const setup = await newSetup(config)
  const message = { ...marketing, template_name: 'big_sale' }
  expect(await sendOne(setup, message)).toEqual(['messages'])
  expect(await latest(setup)).toMatchObject({ status: 'sent', route: null })
})

it.each([131009, 131055, 134100, 134101, 134102])(
  'falls back to the normal way on the setup error %i',
  async (code) => {
    const setup = await newSetup()
    setup.graph.sendErrors['/marketing_messages'] = {
      // As Meta answers 134102.
      status: code === 134102 ? 500 : 400,
      code,
      message: 'Not set up',
    }
    expect(await sendOne(setup)).toEqual(['marketing_messages', 'messages'])
    expect(await latest(setup)).toMatchObject({
      status: 'sent',
      route: 'messages',
    })
  },
)

it.each([
  ['a refusal of the message', 400, 131026, 'failed'],
  ['an outage, where Meta may have taken it', 503, 131016, 'scheduled'],
])('does not fall back on %s', async (_, httpStatus, code, status) => {
  const setup = await newSetup()
  setup.graph.sendErrors['/marketing_messages'] = {
    status: httpStatus,
    code,
    message: 'No',
  }
  expect(await sendOne(setup)).toEqual(['marketing_messages'])
  expect(await latest(setup)).toMatchObject({ status, route: null })
})

it('goes the normal way when the category cannot be read', async () => {
  const setup = await newSetup()
  setup.graph.templates = []
  const message = { ...marketing, template_name: 'unknown_sale' }
  // A rule that is on is held against the template, so its answer is an error here.
  setup.graph.listError = { status: 500, code: 2, message: 'Down' }
  expect(await sendOne(setup, message)).toEqual(['messages'])
  expect(await latest(setup)).toMatchObject({
    status: 'sent',
    route: 'messages',
  })
})

it('corrects the way when Meta reports that it used the other one', async () => {
  const setup = await newSetup()
  await sendOne(setup)
  for (const [category, route] of [
    ['marketing_lite', 'marketing_messages'],
    ['marketing', 'messages'],
  ]) {
    await callback(
      setup,
      change({
        statuses: [
          {
            id: 'wamid.1',
            status: 'delivered',
            timestamp: seconds(Date.now()),
            pricing: { category },
          },
        ],
      }),
    )
    await consumeSends(setup.sends.take(), setup.env)
    expect(await latest(setup)).toMatchObject({ route })
  }
})

it('cannot be turned on without the account the templates are in', async () => {
  startGraph()
  const ingest = await newSendIngest()
  const { business_account_id: _, ...rest } = on
  const response = await connect(ingest, rest)
  expect(response.status).toBe(422)
  expect(await response.text()).toContain('WhatsApp Business Account ID')
})
