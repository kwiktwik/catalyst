import type { Locator, Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import { d1 } from './rules-setup'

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
