import type { Browser, Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import {
  api,
  createRule,
  d1,
  type LocalReceiver,
  q,
  startLocalReceiver,
  writeKey,
} from './rules-setup'

/**
 * KWIK-1732 T2 (R2), T7 (R7) and T9 (R9), on the port 5175 dev server. The
 * link comes out of an email the Worker sent: `channels-worker.ts` hands calls
 * to Resend to the receiver this spec starts, so nothing reaches Resend.
 */

let resend: LocalReceiver

test.beforeEach(async () => {
  resend = await startLocalReceiver()
})

test.afterEach(async () => {
  await resend.close()
})

/** Rows of `suppressions` for the product, read from D1. */
function rowsOf(productId: string) {
  return d1(
    `SELECT medium, user_id, source FROM suppressions WHERE product_id = ${q(productId)}`,
  )
}

/** A product "Acme" whose rule sent `u_1` one email; the link's path in that email. */
async function emailWithLink(page: Page) {
  await logIn(page)
  const productId = await createProduct(page, 'Acme')
  const port = /r-(\d+)\./.exec(resend.url)?.[1]
  const connected = await api<{ channel: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/channels`,
    {
      kind: 'email_resend',
      name: 'Email',
      config: { api_key: `re_e2e_${port}`, from: 'hello@mail.example.com' },
    },
  )
  expect(connected.status).toBe(201)
  await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: connected.body.channel.id,
    message: { subject: 'Hello', html: '<p>Hello</p>' },
  })
  const key = await writeKey(page, productId)
  resend.arrived.length = 0
  const tracked = await page.request.post('/v1/track', {
    headers: { authorization: `Bearer ${key}` },
    data: {
      event: 'signed_up',
      user_id: 'u_1',
      traits: { email: 'asha@example.com' },
    },
  })
  expect(tracked.status()).toBe(202)
  await expect.poll(() => resend.arrived.length, { timeout: 30_000 }).toBe(1)
  const email = JSON.parse(resend.arrived[0]?.body ?? '') as { html: string }
  const href = /<a href="([^"]+)"[^>]*>Unsubscribe<\/a>/.exec(email.html)?.[1]
  if (!href) throw new Error(`no footer link in ${email.html}`)
  return { productId, key, path: new URL(href).pathname }
}

/** A visitor who never logged in: a new browser context, so no cookies. */
async function visitor(
  browser: Browser,
  baseURL: string | undefined,
  javaScriptEnabled = true,
) {
  const context = await browser.newContext({ baseURL, javaScriptEnabled })
  expect(await context.cookies()).toEqual([])
  return { context, page: await context.newPage() }
}

test('T2: opening the link stores nothing, the button unsubscribes, and "Subscribe again" undoes it', async ({
  page,
  browser,
  baseURL,
}) => {
  const { productId, path } = await emailWithLink(page)
  const { context, page: guest } = await visitor(browser, baseURL)

  await guest.goto(path)
  await expect(
    guest.getByRole('heading', { name: 'Stop emails from Acme?' }),
  ).toBeVisible()
  await expect(guest.getByRole('button')).toHaveCount(1)
  expect(rowsOf(productId)).toEqual([])

  await guest.getByRole('button', { name: 'Unsubscribe' }).click()
  await expect(
    guest.getByRole('heading', {
      name: 'You will not get emails from Acme again',
    }),
  ).toBeVisible()
  expect(rowsOf(productId)).toEqual([
    { medium: 'email', user_id: 'u_1', source: 'link' },
  ])

  await guest.getByRole('button', { name: 'Subscribe again' }).click()
  await expect(
    guest.getByRole('heading', { name: 'You will get emails from Acme again' }),
  ).toBeVisible()
  expect(rowsOf(productId)).toEqual([])
  expect(await context.cookies()).toEqual([])
  await context.close()
})

test('T9: with JavaScript off and no session the page renders and its button stores the row', async ({
  page,
  browser,
  baseURL,
}) => {
  const { productId, path } = await emailWithLink(page)
  const { context, page: guest } = await visitor(browser, baseURL, false)

  await guest.goto(path)
  await expect(
    guest.getByRole('heading', { name: 'Stop emails from Acme?' }),
  ).toBeVisible()
  expect(rowsOf(productId)).toEqual([])
  await guest.getByRole('button', { name: 'Unsubscribe' }).click()
  await expect(
    guest.getByRole('heading', {
      name: 'You will not get emails from Acme again',
    }),
  ).toBeVisible()
  expect(rowsOf(productId)).toEqual([
    { medium: 'email', user_id: 'u_1', source: 'link' },
  ])
  await context.close()
})

test('T7: a person page shows the unsubscribe with its source and date, and the switch removes it and adds it back', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Acme')
  const key = await writeKey(page, productId)
  for (const [path, data] of [
    ['/v1/identify', { user_id: 'u_1', traits: { email: 'a@example.com' } }],
    ['/v1/unsubscribe', { user_id: 'u_1', medium: 'email' }],
  ] as const) {
    const response = await page.request.post(path, {
      headers: { authorization: `Bearer ${key}` },
      data,
    })
    expect(response.status()).toBe(200)
  }
  // A date no clock in this test could produce, so the page can only have read it.
  d1(
    `UPDATE suppressions SET created_at = ${Date.UTC(2026, 2, 14, 12)} WHERE product_id = ${q(productId)}`,
  )

  await page.goto(`/products/${productId}/people/u_1`)
  const row = page
    .getByRole('listitem')
    .filter({ has: page.getByText('email', { exact: true }) })
  const toggle = page.getByRole('switch', { name: 'Gets email messages' })
  await expect(row).toContainText(/Unsubscribed .*Mar.*, through the API/)
  await expect(row).toContainText('14')
  await expect(toggle).not.toBeChecked()

  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect(row).toContainText('Gets messages')
  expect(rowsOf(productId)).toEqual([])

  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(row).toContainText(/Unsubscribed .*, on the dashboard/)
  expect(rowsOf(productId)).toEqual([
    { medium: 'email', user_id: 'u_1', source: 'dashboard' },
  ])
})
