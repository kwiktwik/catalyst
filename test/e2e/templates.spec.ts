import { createHmac } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountId, phoneNumberId } from '../fixtures/whatsapp-templates'
import {
  chooseMore,
  confirmTurnOn,
  createProduct,
  expect,
  logIn,
  test,
} from './helpers'
import { api, listRules, writeKey } from './rules-setup'

/** The template list, the picker and delivery updates, against the fake Graph API of `channels-worker.ts`. */

async function whatsApp(page: Page, extra: Record<string, unknown> = {}) {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  const made = await api<{ channel: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/channels`,
    {
      kind: 'whatsapp_cloud',
      name: 'Shop WhatsApp',
      config: {
        phone_number_id: phoneNumberId,
        access_token: 'EAAGtest',
        ...extra,
      },
    },
  )
  expect(made.status).toBe(201)
  return { productId, channelId: made.body.channel.id }
}

test('the Channels screen lists the templates', async ({ page }) => {
  const { productId } = await whatsApp(page, {
    business_account_id: accountId,
  })
  await page.goto(`/products/${productId}/channels`)
  await chooseMore(page, 'Shop WhatsApp', 'Templates')
  await expect(page.getByText('order_shipped')).toBeVisible()
  await expect(
    page.getByText('Hi {{1}}, your order {{2}} has shipped.').first(),
  ).toBeVisible()
  await expect(page.getByText('Paused', { exact: true })).toBeVisible()
  await expect(page.getByText(/carousel part yet/)).toBeVisible()
  await page.screenshot({
    path: 'test-results/templates.png',
    fullPage: true,
  })
  await page.getByLabel('Search templates').fill('big')
  await expect(page.getByText('order_shipped')).toHaveCount(0)
  await page.getByRole('button', { name: 'Close' }).click()
})

test('Delivery updates says what to set up, and a STOP reply shows on the page of that person, where it can be undone', async ({
  page,
}) => {
  const { productId, channelId } = await whatsApp(page)
  await page.goto(`/products/${productId}/channels`)
  await chooseMore(page, 'Shop WhatsApp', 'Delivery updates')
  await expect(page.getByText(`/v1/callbacks/${channelId}`)).toBeVisible()
  await expect(page.getByText(/Add the App secret/)).toBeVisible()
  await page.getByRole('link', { name: 'Edit the channel' }).click()
  await page.getByLabel('App secret').fill('e2e-app-secret')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('heading', { name: /^Edit/ })).toHaveCount(0)
  await chooseMore(page, 'Shop WhatsApp', 'Delivery updates')
  await expect(page.getByText('No update received yet.')).toBeVisible()
  await expect(page.getByText(/Add the App secret/)).toHaveCount(0)

  const key = await writeKey(page, productId)
  const identified = await page.request.post('/v1/identify', {
    headers: { authorization: `Bearer ${key}` },
    data: { user_id: 'u_1', traits: { phone: '+91 98000-00000' } },
  })
  expect(identified.ok()).toBe(true)
  const user = `/api/products/${productId}/people/u_1`
  await expect
    .poll(
      async () =>
        (await api<{ profile: unknown }>(page, 'GET', user)).body.profile,
      { timeout: 15_000 },
    )
    .not.toBeNull()

  const body = JSON.stringify({
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              messages: [
                {
                  from: '919800000000',
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: 'STOP' },
                },
              ],
            },
          },
        ],
      },
    ],
  })
  const signature = createHmac('sha256', 'e2e-app-secret')
    .update(body)
    .digest('hex')
  const received = await page.request.post(`/v1/callbacks/${channelId}`, {
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${signature}`,
    },
    data: body,
  })
  expect(received.status()).toBe(200)
  await page.getByRole('button', { name: 'Check again' }).click()
  await expect(page.getByText(/^Last update received/)).toBeVisible()

  await page.goto(`/products/${productId}/people/u_1`)
  // The timeline below says it too, once it is read.
  await expect(
    page.getByText(/^Unsubscribed .* by replying to a message/),
  ).toBeVisible()
  const gets = page.getByRole('switch', { name: 'Gets whatsapp messages' })
  await expect(gets).not.toBeChecked()
  await gets.click()
  await expect(gets).toBeChecked()
})

test('a rule is made by picking a template: empty values are caught, the preview fills in, and it saves and opens again', async ({
  page,
}) => {
  const { productId } = await whatsApp(page, { business_account_id: accountId })
  const key = await writeKey(page, productId)
  const tracked = await page.request.post('/v1/track', {
    headers: { authorization: `Bearer ${key}` },
    data: {
      event: 'sale_started',
      user_id: 'u_1',
      traits: { first_name: 'Asha', phone: '919800000000' },
      properties: { slug: 'lamps' },
    },
  })
  expect(tracked.status()).toBe(202)
  // The preview reads the stored event, and the queue takes a moment.
  await expect
    .poll(
      async () =>
        (
          await api<{ events: unknown[] }>(
            page,
            'GET',
            `/api/products/${productId}/events`,
          )
        ).body.events.length,
      { timeout: 15_000 },
    )
    .toBe(1)

  await page.goto(`/products/${productId}/rules`)
  await page.getByRole('link', { name: 'New rule' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Sale')
  await page.getByLabel('When this event arrives').selectOption('sale_started')
  await page.getByRole('button', { name: 'Create rule' }).click()
  await expect(page.getByText('Choose a template.')).toBeVisible()

  await page.getByLabel('Template', { exact: true }).selectOption('big_sale/en')
  await expect(page.getByText('Choose a template.')).toHaveCount(0)
  await page.getByLabel('Image link').fill('https://cdn.example/sale.png')
  await page
    .getByLabel('Body {{first_name}}')
    .fill('{{ user.traits.first_name }}')
  await page
    .getByLabel('"Shop now" link ending')
    .fill('{{ event.properties.slug }}')
  await page.getByLabel('Coupon code').fill('DIWALI')
  await page.getByRole('button', { name: 'Create rule' }).click()
  await expect(page.getByText('Fill in Body {{code}}.')).toBeVisible()
  await page.getByLabel('Body {{code}}').fill('DIWALI')
  await expect(page.getByText('Hi Asha, use DIWALI today.')).toBeVisible({
    timeout: 15_000,
  })
  await expect(
    page.getByText('Shop now → https://shop.example/s/lamps'),
  ).toBeVisible()
  await page.screenshot({
    path: 'test-results/template-rule.png',
    fullPage: true,
  })
  await page.getByRole('button', { name: 'Create rule' }).click()
  await expect(page.getByRole('heading', { name: 'Edit Sale' })).toBeVisible()

  expect((await listRules(page, productId))[0]?.message).toEqual({
    template_name: 'big_sale',
    language: 'en',
    header_type: 'image',
    header_param: 'https://cdn.example/sale.png',
    body_param_names: ['first_name', 'code'],
    body_params: ['{{ user.traits.first_name }}', 'DIWALI'],
    button_slots: ['1 url', '2 copy_code'],
    button_params: ['{{ event.properties.slug }}', 'DIWALI'],
  })
  await page.reload()
  await expect(page.getByLabel('Template', { exact: true })).toHaveValue(
    'big_sale/en',
  )
  await expect(page.getByLabel('Coupon code')).toHaveValue('DIWALI')
})

test('without the account id the name is typed as before; a rule whose template was paused says so', async ({
  page,
}) => {
  const { productId, channelId } = await whatsApp(page)
  await page.goto(`/products/${productId}/rules`)
  await page.getByRole('link', { name: 'New rule' }).click()
  await expect(
    page.getByText(/Add the WhatsApp Business Account ID/),
  ).toBeVisible()
  await page.getByLabel('Name', { exact: true }).fill('Shipped')
  await page.getByLabel('When this event arrives').fill('shipped')
  await page.getByLabel('Template name').fill('old_news')
  await page.getByLabel('Language').fill('en_US')
  await page.getByLabel(/^Body parameters/).fill('a\nb')
  await expect(page.getByLabel(/^Button values/)).toHaveCount(0)
  await page.getByRole('button', { name: 'Create rule' }).click()
  await page.getByRole('button', { name: 'Turn on' }).click()
  await confirmTurnOn(page)
  await expect(page.getByRole('button', { name: 'Turn off' })).toBeVisible()
  await page.getByRole('link', { name: 'Back to rules' }).click()
  await expect(page.getByRole('link', { name: 'Edit' })).toBeVisible()
  await expect(page.getByText(/messages will fail/)).toHaveCount(0)

  // The account id is added later: the paused template shows on the rule.
  const edited = await api(
    page,
    'PATCH',
    `/api/products/${productId}/channels/${channelId}`,
    {
      config: {
        phone_number_id: phoneNumberId,
        access_token: '',
        business_account_id: accountId,
      },
    },
  )
  expect(edited.status).toBe(200)
  await page.reload()
  await expect(page.getByText(/messages will fail\. Meta paused/)).toBeVisible()
})

test('templates that cannot be read say what is wrong, and lead to the channel and back', async ({
  page,
  context,
}) => {
  const { productId } = await whatsApp(page, {
    business_account_id: accountId,
    access_token: 'EAAG-expired',
  })
  await page.goto(`/products/${productId}/rules`)
  await page.getByRole('link', { name: 'New rule' }).click()
  const nudge = page.getByRole('alert').filter({ hasText: 'access token' })
  await expect(nudge).toContainText('expired or was revoked')
  await expect(nudge).toContainText('generate a new token')
  await expect(nudge).toContainText('The provider said: Session has expired')
  // The name can still be typed.
  await expect(page.getByLabel('Template name')).toBeVisible()
  await page.getByLabel('Name', { exact: true }).fill('Half written')
  await page.screenshot({
    path: 'test-results/template-nudge.png',
    fullPage: true,
  })

  // The channel opens in its own tab, on its form.
  const opened = context.waitForEvent('page')
  await nudge.getByRole('link', { name: 'Edit the channel' }).click()
  const tab = await opened
  await expect(
    tab.getByRole('heading', { name: 'Edit Shop WhatsApp' }),
  ).toBeVisible()
  await tab.getByLabel('Access token').fill('EAAG-good')
  await tab.getByRole('button', { name: 'Save' }).click()
  await expect(tab.getByRole('heading', { name: /^Edit/ })).toHaveCount(0)
  await tab.close()

  // Try again, unless coming back already did.
  const retry = nudge.getByRole('button', { name: 'Try again' })
  if (await retry.isVisible()) await retry.click()
  await expect(page.getByLabel('Template', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue(
    'Half written',
  )
})

test('an account with no templates points to where one is made', async ({
  page,
}) => {
  const { productId } = await whatsApp(page, {
    business_account_id: accountId,
    access_token: 'EAAG-empty',
  })
  await page.goto(`/products/${productId}/channels`)
  await chooseMore(page, 'Shop WhatsApp', 'Templates')
  await expect(
    page.getByText('This account has no templates yet.'),
  ).toBeVisible()
  await expect(
    page.getByRole('link', { name: 'Create a template' }),
  ).toHaveAttribute('href', new RegExp(`waba_id=${accountId}`))
})
