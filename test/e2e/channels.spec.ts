import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'

/**
 * The Channels screen against a local receiver this spec starts. The Worker
 * (`channels-worker.ts`) sends `https://r-<port>.catalyst.test/...` to it, and
 * also holds the fake kind of `test/fixtures/fake-channel.ts`.
 */

type Arrived = { headers: IncomingMessage['headers']; body: string }

let server: Server
let receiverUrl: string
const arrived: Arrived[] = []

test.beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      arrived.push({ headers: request.headers, body })
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  receiverUrl = `https://r-${port}.catalyst.test/hook`
})

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

const secret = 'whsec_e2e_0123456789abcdef'

async function openChannels(page: Page): Promise<string> {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  await page.getByRole('link', { name: 'Channels', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/products/${productId}/channels$`))
  await expect(
    page.getByRole('heading', { name: 'No channels yet' }),
  ).toBeVisible()
  return productId
}

async function pickKind(page: Page, label: string) {
  await page.getByRole('link', { name: 'Connect a channel' }).click()
  await page.getByRole('link', { name: new RegExp(`^${label}`) }).click()
}

/** The Send test form's own button (the channel row has one with the same name). */
async function submitTest(page: Page) {
  await page.locator('form').getByRole('button', { name: 'Send test' }).click()
}

async function connectFake(page: Page, token: string) {
  await pickKind(page, 'Fake channel')
  await page.getByLabel('Name', { exact: true }).fill('Fake one')
  await page.getByLabel('Account name').fill('Acme')
  await page.getByLabel('Access token').fill(token)
  await page.getByRole('button', { name: 'Connect' }).click()
}

test('T1: the connect list shows the registry kinds and the webhook form shows its fields', async ({
  page,
}) => {
  await openChannels(page)
  const response = await page.request.get('/api/channel-kinds')
  const { kinds } = (await response.json()) as {
    kinds: Array<{ kind: string; label: string }>
  }
  expect(kinds.map((kind) => kind.kind)).toEqual([
    'webhook',
    'whatsapp_cloud',
    'email_resend',
    'email_cloudflare',
    'fake',
  ])

  await page.getByRole('link', { name: 'Connect a channel' }).click()
  await expect(page).toHaveURL(/\/channels\/new$/)
  const choices = page.getByRole('main').getByRole('listitem').getByRole('link')
  await expect(choices).toHaveCount(kinds.length)
  for (const kind of kinds) {
    await expect(
      page.getByRole('link', { name: new RegExp(`^${kind.label}`) }),
    ).toBeVisible()
  }

  await page.getByRole('link', { name: /^Webhook/ }).click()
  await expect(
    page.getByRole('heading', { name: 'Connect Webhook' }),
  ).toBeVisible()
  await expect(page.getByLabel('Name', { exact: true })).toBeVisible()
  await expect(page.getByLabel('URL')).toBeVisible()
  await expect(page.getByLabel('Signing secret')).toHaveAttribute(
    'type',
    'password',
  )
})

test('T3, T4: a connected webhook shows only the last 4 of its secret, and Send test shows "sent"', async ({
  page,
}) => {
  await openChannels(page)
  arrived.length = 0
  await pickKind(page, 'Webhook')
  await page.getByLabel('Name', { exact: true }).fill('Orders hook')
  await page.getByLabel('URL').fill(receiverUrl)
  await page.getByLabel('Signing secret').fill(secret)
  await page.getByRole('button', { name: 'Connect' }).click()

  await expect(page.getByText('Orders hook')).toBeVisible()
  await expect(page.getByText('Working', { exact: true })).toBeVisible()
  await expect(
    page.getByText(`Signing secret …${secret.slice(-4)}`),
  ).toBeVisible()
  // The connect ping reached the receiver.
  expect(arrived.map((request) => JSON.parse(request.body))).toEqual([
    { type: 'ping' },
  ])
  await page.reload()
  await expect(
    page.getByText(`Signing secret …${secret.slice(-4)}`),
  ).toBeVisible()
  expect(await page.content()).not.toContain(secret)

  await page.getByRole('button', { name: 'Send test' }).click()
  await page.getByLabel(/^Text/).fill('Hello from Playwright')
  await submitTest(page)
  await expect(page.getByRole('status')).toHaveText(/sent/i)

  expect(arrived).toHaveLength(2)
  const test = arrived[1]
  expect(JSON.parse(test?.body ?? '')).toMatchObject({
    text: 'Hello from Playwright',
  })
  expect(test?.headers['idempotency-key']).toBeTruthy()
  expect(test?.headers['x-catalyst-signature']).toMatch(/^sha256=[0-9a-f]{64}$/)
})

test('T7, T8: the fake kind connects and test-sends from its own fields; channelBroken shows red with Reconnect', async ({
  page,
}) => {
  await openChannels(page)
  await pickKind(page, 'Fake channel')
  // T8: the connect form is drawn from the fake kind's configFields.
  await expect(page.getByLabel('Account name')).toBeVisible()
  await expect(page.getByLabel('Access token')).toHaveAttribute(
    'type',
    'password',
  )
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('link', { name: 'Cancel' }).click()

  await connectFake(page, 'tok_live_abcdef123456')
  await expect(page.getByText('Fake one')).toBeVisible()
  await expect(page.getByText('Access token …3456')).toBeVisible()

  // T8: Send test is drawn from messageFields, plus "to" for recipientTrait.
  await page.getByRole('button', { name: 'Send test' }).click()
  await page.getByLabel('To (fake_id)').fill('user-42')
  await expect(page.getByLabel('Outcome')).toBeVisible()
  await page.getByLabel('Tags').fill('vip\nnew')
  await page.getByLabel('Outcome').selectOption('sent')
  await submitTest(page)
  await expect(page.getByRole('status')).toHaveText(/sent/i)

  // T7: a send that returns channelBroken.
  await page.getByLabel('Outcome').selectOption('broken')
  await submitTest(page)
  // The form's own result; the channel row below shows its reason as an alert too.
  await expect(page.locator('form').getByRole('alert')).toContainText(
    'Not sent: token revoked',
  )
  await page.getByRole('button', { name: 'Close' }).click()

  await expect(page.getByText('Error', { exact: true })).toBeVisible()
  await expect(page.getByRole('listitem').getByRole('alert')).toHaveText(
    'token revoked',
  )
  const reconnect = page.getByRole('link', { name: 'Reconnect' })
  await expect(reconnect).toBeVisible()
  await page.screenshot({ path: 'test-results/channel-error.png' })

  await reconnect.click()
  await expect(
    page.getByRole('heading', { name: 'Edit Fake one' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Working', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Reconnect' })).toHaveCount(0)
})

test('T9: a kind whose verify says "token expired" shows it and saves nothing', async ({
  page,
}) => {
  await openChannels(page)
  await connectFake(page, 'expired')
  await expect(page.getByText('token expired')).toBeVisible()
  await page.getByRole('link', { name: 'Channels', exact: true }).click()
  // What was typed is not saved, so leaving asks.
  await page.getByRole('button', { name: 'Leave' }).click()
  await expect(
    page.getByRole('heading', { name: 'No channels yet' }),
  ).toBeVisible()
})
