import { afterEach, expect, it, vi } from 'vitest'
import type { ChannelTemplate } from '../src/worker/channels'
import { filledPart } from '../src/worker/channels/templates'
import {
  componentsOf,
  readTemplate,
} from '../src/worker/channels/whatsapp-cloud-templates'
import { call, login } from './api'
import { channelsPath } from './channels'
import { orderShipped, phoneNumberId } from './fixtures/whatsapp-templates'
import {
  config,
  connect,
  newWhatsApp,
  startGraph,
  type WhatsApp,
} from './graph'
import { track } from './ingest'
import {
  deliveryRows,
  drainAll,
  newSendIngest,
  patchRule,
  rulesPath,
} from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

function listTemplates(setup: WhatsApp, session = setup.session) {
  return call(
    'GET',
    `${channelsPath(setup.productId, setup.channelId)}/templates`,
    { session },
  )
}

function saveRule(
  setup: WhatsApp,
  message: Record<string, unknown>,
  enabled = true,
) {
  return call('POST', rulesPath(setup.productId), {
    session: setup.session,
    body: {
      name: 'Shipped',
      event_name: 'shipped',
      channel_id: setup.channelId,
      message,
      enabled,
    },
  })
}

const shipped = {
  template_name: 'order_shipped',
  language: 'en_US',
  body_params: ['{{ user.traits.name }}', '{{ event.properties.order }}'],
}

it('lists the templates with their inputs, and says which cannot be used', async () => {
  const setup = await newWhatsApp()
  const response = await listTemplates(setup)
  expect(response.status).toBe(200)
  const body = (await response.json()) as {
    templates: ChannelTemplate[]
    truncated: boolean
  }
  expect(body.truncated).toBe(false)
  const byName = new Map(body.templates.map((item) => [item.name, item]))
  expect(byName.get('order_shipped')).toMatchObject({
    language: 'en_US',
    category: 'Utility',
    problem: null,
    set: {},
    inputs: [
      { key: 'body_params', index: 0, label: 'Body {{1}}', example: 'Asha' },
      { key: 'body_params', index: 1, label: 'Body {{2}}', example: '981' },
    ],
  })
  expect(byName.get('big_sale')?.set).toEqual({
    header_type: 'image',
    body_param_names: ['first_name', 'code'],
    button_slots: ['1 url', '2 copy_code'],
  })
  expect(byName.get('old_news')?.problem).toMatch(/paused/)
  expect(byName.get('cards')?.problem).toMatch(/carousel/)
})

it('reads every page of a long list, and stops at the limit', async () => {
  const setup = await newWhatsApp()
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...orderShipped,
      name: `t_${i}`,
    }))
  setup.graph.templates = many(250)
  const first = (await (await listTemplates(setup)).json()) as {
    templates: unknown[]
    truncated: boolean
  }
  expect(first.templates).toHaveLength(250)
  expect(first.truncated).toBe(false)
  setup.graph.templates = many(1200)
  const cut = (await (await listTemplates(setup)).json()) as typeof first
  expect(cut.templates).toHaveLength(1000)
  expect(cut.truncated).toBe(true)
})

it("answers a missing account id and another account's channel", async () => {
  const { business_account_id: _, ...withoutId } = config
  const bare = await newWhatsApp(withoutId)
  expect(await (await listTemplates(bare)).json()).toMatchObject({
    templates: [],
    problem: { setup: true, action: 'edit_channel' },
  })

  const setup = await newWhatsApp()
  const other = await login()
  expect((await listTemplates(setup, other.session)).status).toBe(404)
})

it.each([
  ['an expired token', 401, 190, 'edit_channel', /expired or was revoked/],
  ['a missing permission', 403, 200, 'edit_channel', /may not read/],
  ['a wrong account id', 400, 100, 'edit_channel', /does not find/],
  ['a rate limit', 400, 80007, 'retry', /limiting/],
  ['an outage', 503, 2, 'retry', /not answering/],
])(
  'says what is wrong and what to do next for %s',
  async (_, status, code, action, title) => {
    const setup = await newWhatsApp()
    setup.graph.listError = { status, code, message: "Meta's words" }
    const response = await listTemplates(setup)
    expect(response.status).toBe(200)
    const { problem } = (await response.json()) as {
      problem: { title: string; next: string[]; action: string; detail: string }
    }
    expect(problem.title).toMatch(title)
    expect(problem.next.length).toBeGreaterThan(0)
    expect(problem).toMatchObject({ action, detail: "Meta's words" })
  },
)

it('refuses to connect a number that is not in the account', async () => {
  startGraph()
  const ingest = await newSendIngest()
  const wrongAccount = await connect(ingest, {
    ...config,
    business_account_id: '999',
  })
  expect(wrongAccount.status).toBe(422)
  expect(await wrongAccount.text()).toMatch(
    /does not find this WhatsApp Business Account.*Unknown object/,
  )
})

it('looks for the number on every page of the account', async () => {
  const graph = startGraph()
  const ingest = await newSendIngest()
  const others = Array.from({ length: 100 }, (_, i) => `9${i}`)
  graph.numbers = others
  const missing = await connect(ingest)
  expect(missing.status).toBe(422)
  expect(await missing.text()).toMatch(/does not belong to that/)
  graph.numbers = [...others, phoneNumberId]
  expect((await connect(ingest)).status).toBe(201)
})

it.each([
  ['too few values', { ...shipped, body_params: ['x'] }, 'body_params.1'],
  [
    'a blank between two values',
    { ...shipped, body_params: ['a', '', 'c'] },
    'body_params.1',
  ],
  ['too many', { ...shipped, body_params: ['a', 'b', 'c'] }, 'body_params'],
  ['another language', { ...shipped, language: 'en' }, 'template_name'],
  ['a paused one', { ...shipped, template_name: 'old_news' }, 'template_name'],
  ['an unknown name', { ...shipped, template_name: 'nope' }, 'template_name'],
])('refuses a rule with %s', async (_, message, field) => {
  const setup = await newWhatsApp()
  const response = await saveRule(setup, message)
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: { code: `invalid_message.${field}` },
  })
})

it('keeps a rule that is off without a check, and checks it when it is turned on', async () => {
  const setup = await newWhatsApp()
  const message = { ...shipped, template_name: 'old_news' }
  const saved = await saveRule(setup, message, false)
  expect(saved.status).toBe(201)
  const { rule } = (await saved.json()) as { rule: { id: string } }
  expect((await patchRule(setup, rule.id, { enabled: true })).status).toBe(400)
  setup.graph.templates = [{ ...orderShipped, name: 'old_news' }]
  expect((await patchRule(setup, rule.id, { enabled: true })).status).toBe(200)
  // Turning a rule off never needs the provider.
  setup.graph.templates = []
  expect((await patchRule(setup, rule.id, { enabled: false })).status).toBe(200)
})

it('saves with a warning when Meta cannot be asked, and with none when the account id is not set', async () => {
  const setup = await newWhatsApp()
  setup.graph.listError = { status: 500, code: 2, message: 'Down' }
  const saved = await saveRule(setup, shipped)
  expect(saved.status).toBe(201)
  expect(await saved.json()).toMatchObject({
    warning: expect.stringMatching(/Meta is not answering.*try again/),
  })

  const { business_account_id: _, ...withoutId } = config
  const bare = await newWhatsApp(withoutId)
  const plain = await saveRule(bare, shipped)
  expect(await plain.json()).toMatchObject({ warning: null })
  expect(bare.graph.urls).toEqual([])
})

it('sends an image header, named variables, a link button and a coupon; the names come from the template', async () => {
  const setup = await newWhatsApp()
  // As an API caller sends it: no header_type, names or slots.
  const saved = await saveRule(setup, {
    template_name: 'big_sale',
    language: 'en',
    header_param: 'https://cdn.example/{{ event.properties.image }}',
    body_params: ['{{ user.traits.name }}', 'DIWALI'],
    button_params: ['{{ event.properties.slug }}', 'DIWALI'],
  })
  expect(saved.status).toBe(201)
  await track(setup, {
    event: 'shipped',
    user_id: 'u1',
    traits: { name: 'Asha', phone: '+91 98000-00000' },
    properties: { image: 'a.png', slug: 'lamps' },
  })
  await drainAll(setup)
  expect(setup.graph.sends).toHaveLength(1)
  expect(setup.graph.sends[0]?.template).toEqual({
    name: 'big_sale',
    language: { code: 'en' },
    components: [
      {
        type: 'header',
        parameters: [
          { type: 'image', image: { link: 'https://cdn.example/a.png' } },
        ],
      },
      {
        type: 'body',
        parameters: [
          { type: 'text', parameter_name: 'first_name', text: 'Asha' },
          { type: 'text', parameter_name: 'code', text: 'DIWALI' },
        ],
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '1',
        parameters: [{ type: 'text', text: 'lamps' }],
      },
      {
        type: 'button',
        sub_type: 'copy_code',
        index: '2',
        parameters: [{ type: 'coupon_code', coupon_code: 'DIWALI' }],
      },
    ],
  })
  expect((await deliveryRows(setup.productId))[0]?.status).toBe('sent')
})

it('refuses to turn on a rule whose template changed since it was chosen', async () => {
  const setup = await newWhatsApp()
  const response = await saveRule(setup, {
    template_name: 'big_sale',
    language: 'en',
    header_type: 'video',
    header_param: 'https://cdn.example/a.mp4',
    body_params: ['a', 'b'],
    button_params: ['c', 'd'],
  })
  expect(response.status).toBe(400)
  expect(await response.text()).toMatch(/changed since it was chosen/)
})

it('fills a preview in one pass, so a value that looks like a variable stays', async () => {
  const setup = await newWhatsApp()
  const { templates } = (await (await listTemplates(setup)).json()) as {
    templates: ChannelTemplate[]
  }
  const template = templates.find((item) => item.name === 'order_shipped')
  if (!template) throw new Error('no template')
  const values = ['{{2}}', '981']
  expect(
    filledPart(template, 0, (input) => values[input.index ?? 0] ?? ''),
  ).toBe('Hi {{2}}, your order 981 has shipped.')
})

it.each([
  [
    'Hi {{name}}, see {{name_url}}',
    ['Asha', 'https://shop.example/a'],
    'Hi Asha, see https://shop.example/a',
  ],
  [
    '{{1}} {{2}} {{3}} {{4}} {{5}} {{6}} {{7}} {{8}} {{9}} {{10}}',
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'],
    'a b c d e f g h i j',
  ],
])('fills %s whole', (text, values, filled) => {
  const template = readTemplate({
    name: 't',
    language: 'en',
    status: 'APPROVED',
    components: [{ type: 'BODY', text }],
  })
  if (!template) throw new Error('no template')
  expect(
    filledPart(template, 0, (input) => values[input.index ?? 0] ?? ''),
  ).toBe(filled)
})

it('keeps the longer of two placeholders that start together', () => {
  const input = { key: 'v', label: '', required: true, part: 0 }
  const template: ChannelTemplate = {
    id: 't',
    name: 't',
    language: null,
    category: null,
    status: { label: '', tone: 'good' },
    problem: null,
    pick: {},
    set: {},
    inputs: [
      { ...input, index: 0, placeholder: ':name' },
      { ...input, index: 1, placeholder: ':name_url' },
    ],
    parts: [{ role: 'body', text: 'Hi :name, see :name_url' }],
  }
  const values = ['Asha', '/a']
  expect(filledPart(template, 0, (item) => values[item.index ?? 0] ?? '')).toBe(
    'Hi Asha, see /a',
  )
})

it.each([
  ['New York', 'New%20York'],
  ['Gonçalves', 'Gon%C3%A7alves'],
  ['a:b|c&d', 'a%3Ab%7Cc%26d'],
  ['orders/981', 'orders/981'],
])('sends the link ending %j as %s, and the coupon as typed', (typed, sent) => {
  const built = componentsOf({
    button_slots: ['0 url', '1 copy_code'],
    button_params: [typed, typed],
  })
  expect(built).toMatchObject({
    ok: true,
    components: [
      { parameters: [{ type: 'text', text: sent }] },
      { parameters: [{ type: 'coupon_code', coupon_code: typed }] },
    ],
  })
})

it('sends a link ending with half an emoji instead of throwing', () => {
  const built = componentsOf({
    button_slots: ['0 url'],
    button_params: ['a\uD83D'],
  })
  // As JSON, so a failure can be printed.
  expect(JSON.stringify(built)).toContain('"a%EF%BF%BD"')
})
