import type { Locator, Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import { d1 } from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * KWIK-1734 T8 (R8), on the port 5175 dev server. The prune covers
 * every product of a deployment, so this spec is the only one on that server
 * that fires the nightly cron.
 */

async function firePrune(page: Page): Promise<void> {
  const response = await page.request.get(
    '/cdn-cgi/handler/scheduled?cron=0+3+*+*+*',
  )
  expect(response.status()).toBe(200)
}

/** The value beside a label in one of the screen's lists. */
function valueBeside(page: Page, label: string): Locator {
  return page
    .locator('dl > div')
    .filter({ has: page.getByText(label, { exact: true }) })
    .locator('dd')
}

test('T8: Settings shows 90 and 180 days and, after a prune, its time', async ({
  page,
}) => {
  await logIn(page)
  await createProduct(page, 'Shop')
  const startedAt = Date.now()
  await firePrune(page)

  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(valueBeside(page, 'Events')).toHaveText('90 days')
  await expect(
    valueBeside(page, 'Messages sent, skipped or failed'),
  ).toHaveText('180 days')

  // The time on the screen is the stored time of this run.
  const [row] = d1("SELECT value FROM meta WHERE key = 'prune_last_run_at'")
  const ranAt = Number(row?.value)
  expect(ranAt).toBeGreaterThanOrEqual(startedAt)
  expect(ranAt).toBeLessThanOrEqual(Date.now())
  const shown = await page.evaluate(
    (time) =>
      new Date(time).toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    ranAt,
  )
  await expect(valueBeside(page, 'Last cleanup')).toHaveText(shown)
})

test('message cap: a wrong number is refused beside its input, then a cap is set and removed', async ({
  page,
}) => {
  await logIn(page)
  const id = await createProduct(page, 'Shop')
  await page.goto(`/products/${id}/settings`)
  const form = page.getByRole('form', { name: 'Cap on emails' })
  await expect(form.getByText('no cap')).toBeVisible()
  await form.getByLabel(/^Messages/).fill('0')
  await form.getByLabel(/^In days/).fill('7')
  await form.getByRole('button', { name: 'Set cap' }).click()
  await expect(form.getByText(/^Enter the messages as/)).toBeVisible()
  await form.getByLabel(/^Messages/).fill('3')
  await form.getByRole('button', { name: 'Set cap' }).click()
  await expect(form.getByText('at most 3 in 7 days')).toBeVisible()
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'settings message cap', name)
  }
  await page.reload()
  await expect(form.getByText('at most 3 in 7 days')).toBeVisible()
  await form.getByRole('button', { name: 'Remove cap' }).click()
  await expect(form.getByText('no cap')).toBeVisible()
})

test('keep for: the rows the next clean-up removes are asked about before the days are saved', async ({
  page,
}) => {
  await logIn(page)
  const id = await createProduct(page, 'Shop')
  // The next clean-up is a day away at most, so this is over 31 days old then.
  const old = Date.now() - 40 * 24 * 60 * 60 * 1000
  d1(`INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
      VALUES ('${id}', 'old', 'paid', 'u_1', ${old}, ${old}, '{}')`)
  await page.goto(`/products/${id}/settings`)
  const form = page.getByRole('form', { name: 'Keep for' })
  await form.getByLabel(/^Events, days/).fill('30')
  await form.getByRole('button', { name: 'Save days' }).click()
  await expect(form.getByText(/^Keep events for 31 to 90 days/)).toBeVisible()
  await form.getByLabel(/^Events, days/).fill('31')
  await form.getByRole('button', { name: 'Save days' }).click()
  const asked = page.getByRole('alertdialog')
  await expect(asked).toContainText(
    'removes 1 event, 0 messages and 0 records of flows of this product',
  )
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'settings keep for asked', name)
  }
  await asked.getByRole('button', { name: 'Cancel' }).click()
  await expect(valueBeside(page, 'Events')).toHaveText('90 days')
  await form.getByRole('button', { name: 'Save days' }).click()
  await asked.getByRole('button', { name: 'Save' }).click()
  await expect(valueBeside(page, 'Events')).toHaveText('31 days')
})

test('sensitive values: a wrong line is refused, and a saved one is dots on the person', async ({
  page,
}) => {
  await logIn(page)
  const id = await createProduct(page, 'Shop')
  d1(`INSERT INTO profiles (product_id, user_id, traits, created_at, updated_at)
      VALUES ('${id}', 'u_1', '{"code":"SECRET-1","city":"Pune"}', 1, 1)`)
  await page.goto(`/products/${id}/settings`)
  const list = page.getByLabel(/^One on each line/)
  await list.fill('code')
  await page.getByRole('button', { name: 'Save list' }).click()
  await expect(page.getByText(/^Start each value with/)).toBeVisible()
  await list.fill('traits.code')
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'settings sensitive values', name)
  }
  await page.getByRole('button', { name: 'Save list' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.goto(`/products/${id}/people/u_1`)
  await expect(page.getByText('••••')).toBeVisible()
  await expect(page.getByText('Pune')).toBeVisible()
  await expect(page.getByText('SECRET-1')).toHaveCount(0)
})

test('message events: a URL that cannot be used is refused beside the form, and nothing is stored', async ({
  page,
}) => {
  await logIn(page)
  await createProduct(page, 'Shop')
  await page.getByRole('link', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Add URL' }).click()
  await expect(page.getByText('Enter a URL.')).toBeVisible()
  await page.getByLabel('URL', { exact: true }).fill('http://app.example.com')
  await page.getByLabel(/^Signing secret/).fill('events_secret_0123456789')
  await page.getByRole('button', { name: 'Add URL' }).click()
  await expect(
    page.getByText('The URL must start with https://.'),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Remove URL' })).toHaveCount(0)
})

test('message events: a URL that fails says so, and is removed after a question', async ({
  page,
}) => {
  await logIn(page)
  const id = await createProduct(page, 'Shop')
  // Saving needs a server on https, so the row is written here.
  const url = `https://app.example.com/${'message-events'.repeat(8)}`
  d1(`INSERT INTO message_event_urls (product_id, url, secret, created_at, updated_at, last_error)
      VALUES ('${id}', '${url}', 'v1.x.x', 1, 1, 'The URL answered 500.')`)
  await page.goto(`/products/${id}/settings`)
  await expect(page.getByLabel('URL', { exact: true })).toHaveValue(url)
  await expect(page.getByText('The URL answered 500.')).toBeVisible()
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'settings message events', name)
  }
  await page.getByRole('button', { name: 'Remove URL' }).click()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Add URL' })).toBeVisible()
  expect(
    d1(`SELECT * FROM message_event_urls WHERE product_id = '${id}'`),
  ).toEqual([])
})
