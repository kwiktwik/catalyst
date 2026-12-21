import { afterEach, expect, it, vi } from 'vitest'
import {
  parse,
  render,
  type TemplateMode,
  type TemplateValues,
} from '../src/worker/template'
import { track } from './ingest'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  newWebhookSetup,
  sentBody,
} from './rules'

afterEach(() => {
  vi.unstubAllGlobals()
})

const values: TemplateValues = {
  event: {
    name: 'order_paid',
    properties: {
      amount: 499,
      order: { id: 'o_9' },
      note: 'Hi {{ user.id }}',
      html: '<script>alert(1)</script>',
    },
  },
  user: { id: 'u_42', traits: { first_name: 'Asha', paid: true } },
  product: { name: 'Demo shop' },
  unsubscribe_url: 'https://example.com/u/abc',
}

function run(template: string, mode: TemplateMode = 'text') {
  const parsed = parse(template)
  if (!parsed.ok) throw new Error(parsed.message)
  return render(parsed.parts, values, mode)
}

it('T4: every root renders', () => {
  expect(run('{{ event.name }}')).toEqual({ ok: true, text: 'order_paid' })
  expect(run('{{ event.properties.amount }}')).toEqual({
    ok: true,
    text: '499',
  })
  expect(run('{{ event.properties.order.id }}')).toEqual({
    ok: true,
    text: 'o_9',
  })
  expect(run('{{ user.id }}')).toEqual({ ok: true, text: 'u_42' })
  expect(run('{{ user.traits.first_name }}')).toEqual({
    ok: true,
    text: 'Asha',
  })
  expect(run('{{ user.traits.paid }}')).toEqual({ ok: true, text: 'true' })
  expect(run('{{ product.name }}')).toEqual({ ok: true, text: 'Demo shop' })
  expect(run('{{ unsubscribe_url }}')).toEqual({
    ok: true,
    text: 'https://example.com/u/abc',
  })
  expect(
    run(
      'Hi {{user.traits.first_name}}, {{ event.name }} for {{ product.name }}.',
    ),
  ).toEqual({ ok: true, text: 'Hi Asha, order_paid for Demo shop.' })
})

it('T4: the default filter fills a missing value and leaves a present one', () => {
  expect(run('Hi {{ user.traits.nickname | default: "there" }}')).toEqual({
    ok: true,
    text: 'Hi there',
  })
  expect(run("Hi {{ user.traits.nickname | default: 'friend' }}")).toEqual({
    ok: true,
    text: 'Hi friend',
  })
  expect(run('Hi {{ user.traits.first_name | default: "there" }}')).toEqual({
    ok: true,
    text: 'Hi Asha',
  })
  // With no default, the path of the first missing variable comes back.
  expect(run('Hi {{ user.traits.nickname }} {{ user.traits.city }}')).toEqual({
    ok: false,
    missing: 'user.traits.nickname',
  })
})

it('T4: a value containing {{ x }} stays literal (one pass)', () => {
  expect(run('Note: {{ event.properties.note }}')).toEqual({
    ok: true,
    text: 'Note: Hi {{ user.id }}',
  })
})

it('T4: a delivery sends a property value containing {{ x }} as it is', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'commented',
    channel_id: setup.channelId,
    message: { text: 'You wrote: {{ event.properties.body }}' },
  })
  await track(setup, {
    event: 'commented',
    user_id: 'u_1',
    properties: { body: 'Hi {{ user.id }} and {{ product.name }}' },
  })
  await drainAll(setup)
  expect(setup.receiver.received).toHaveLength(1)
  expect(sentBody(setup.receiver).text).toBe(
    'You wrote: Hi {{ user.id }} and {{ product.name }}',
  )
})

it('T4: <script> is escaped in an html field and untouched in a text field', () => {
  expect(run('<p>{{ event.properties.html }}</p>', 'html')).toEqual({
    ok: true,
    text: '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>',
  })
  expect(run('{{ user.traits.none | default: "<b>x</b>" }}', 'html')).toEqual({
    ok: true,
    text: '&lt;b&gt;x&lt;/b&gt;',
  })
  expect(run('<p>{{ event.properties.html }}</p>', 'text')).toEqual({
    ok: true,
    text: '<p><script>alert(1)</script></p>',
  })
})

it('T4: a delivery with a missing variable is skipped with missing_variable and its path, and nothing is sent', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
  })
  await track(setup, { event: 'signed_up', user_id: 'u_nameless' })
  await drainAll(setup)

  const rows = await deliveryRows(setup.productId)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    status: 'skipped',
    reason: 'missing_variable',
    last_error: 'user.traits.first_name',
    sent_at: null,
  })
  expect(setup.receiver.received).toHaveLength(0)
})
