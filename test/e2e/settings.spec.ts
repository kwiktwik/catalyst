import type { Locator, Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import { d1, q } from './rules-setup'

/**
 * KWIK-1734 T8 (R8), on the port 5175 dev server. The counts cover every
 * product of a deployment, so this spec is the only one on that server that
 * writes rows old enough to be pruned or fires the nightly cron.
 */

const day = 24 * 60 * 60 * 1000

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

test('T8: Settings shows 90 and 180 days and, after a prune, its time and counts', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  // Whatever an earlier local run left goes first, so the counts below are exact.
  await firePrune(page)

  const now = Date.now()
  const old = now - 200 * day
  d1(
    `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties)
     VALUES ${[1, 2, 3].map((i) => `(${q(productId)}, 'old_${i}', 'signed_up', 'u_1', ${old}, ${old}, '{}')`).join(', ')},
       (${q(productId)}, 'new_1', 'signed_up', 'u_1', ${now}, ${now}, '{}')`,
  )
  d1(
    `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, created_at, updated_at)
     VALUES ${[1, 2].map((i) => `(${q(`dlv_${productId}_${i}`)}, ${q(productId)}, 'rule_x', 'old_${i}', 'u_1', 'ch_x', 'sent', ${old}, 1, ${old}, ${old})`).join(', ')}`,
  )
  const startedAt = Date.now()
  await firePrune(page)

  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(valueBeside(page, 'Events').first()).toHaveText('90 days')
  await expect(
    valueBeside(page, 'Messages sent, skipped or failed'),
  ).toHaveText('180 days')

  await expect(valueBeside(page, 'Events').last()).toHaveText('3')
  await expect(valueBeside(page, 'Messages')).toHaveText('2')
  await expect(valueBeside(page, 'Expired logins')).toHaveText('0')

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
  await expect(page.getByText(`Ran ${shown}.`)).toBeVisible()
})
