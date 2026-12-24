import { createProduct, expect, logIn, test } from './helpers'
import {
  createWriteKey,
  eventRows,
  sendEvents,
  type TrackBody,
  waitForStored,
} from './ingest'

test('R6: with 120 events the screen shows 50, Older shows 100, and each filter narrows the list', async ({
  page,
}) => {
  test.setTimeout(90_000)
  await logIn(page)
  const productId = await createProduct(page, 'Busy shop')
  const key = await createWriteKey(page, productId)

  // 120 events: 60 signed_up, 40 order_paid, 20 cart_abandoned; u_1 has 24 of them.
  const names = [
    'signed_up',
    'order_paid',
    'signed_up',
    'order_paid',
    'signed_up',
    'cart_abandoned',
  ]
  const bodies: TrackBody[] = Array.from({ length: 120 }, (_, i) => ({
    event: names[i % names.length] ?? 'signed_up',
    user_id: i % 5 === 0 ? 'u_1' : `other_${i}`,
    event_id: `seed:${i}`,
  }))
  await sendEvents(page.request, key, bodies)
  await waitForStored(page.request, productId, 120)

  await page.goto(`/products/${productId}/events`)
  await expect(eventRows(page)).toHaveCount(50)
  await page.getByRole('button', { name: 'Older' }).click()
  await expect(eventRows(page)).toHaveCount(100)
  await page.getByRole('button', { name: 'Older' }).click()
  await expect(eventRows(page)).toHaveCount(120)
  await expect(page.getByRole('button', { name: 'Older' })).toHaveCount(0)

  // Filter by event name: 20 cart_abandoned.
  await page.locator('select[name="name"]').selectOption('cart_abandoned')
  await page.getByRole('button', { name: 'Filter' }).click()
  await expect(eventRows(page)).toHaveCount(20)
  for (const text of await eventRows(page).allTextContents()) {
    expect(text).toContain('cart_abandoned')
  }

  // Filter by user id: 24 events of u_1.
  await page.getByRole('button', { name: 'Clear' }).click()
  // Clear redraws the filter form; type into the new one.
  await expect(page).toHaveURL(new RegExp(`/products/${productId}/events$`))
  await expect(page.getByRole('button', { name: 'Clear' })).toHaveCount(0)
  await page.getByLabel('User id').fill('u_1')
  await page.getByRole('button', { name: 'Filter' }).click()
  await expect(eventRows(page)).toHaveCount(24)
  for (const text of await eventRows(page).allTextContents()) {
    expect(text).toContain('u_1')
  }

  // Both filters at once: u_1's order_paid events only.
  await page.locator('select[name="name"]').selectOption('order_paid')
  await page.getByRole('button', { name: 'Filter' }).click()
  const expected = bodies.filter(
    (b) => b.user_id === 'u_1' && b.event === 'order_paid',
  ).length
  expect(expected).toBeGreaterThan(0)
  expect(expected).toBeLessThan(24)
  await expect(eventRows(page)).toHaveCount(expected)
})

test("R6: a product with no events shows the curl with the page's own host", async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Quiet shop')
  await page.goto(`/products/${productId}/events`)
  await expect(
    page.getByRole('heading', { name: 'No events yet' }),
  ).toBeVisible()
  const origin = new URL(page.url()).origin
  const command = page.locator('pre', { hasText: 'curl' })
  await expect(command).toContainText(`curl -X POST ${origin}/v1/track`)
  await expect(command).toContainText('YOUR_WRITE_KEY')
  await expect(command).toContainText('"event_id"')
  await expect(page.getByText('For your agent')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Create key & copy prompt' }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Copy prompt', exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('link', { name: 'Manage keys' })).toBeVisible()
  const guide = page.locator('pre', { hasText: 'CATALYST_WRITE_KEY' })
  await expect(guide).toContainText(`Host: ${origin}`)
  await expect(guide).toContainText(`Product: Quiet shop (${productId})`)
  await expect(guide).toContainText(`POST ${origin}/v1/track`)
  await expect(guide).toContainText(`POST ${origin}/v1/identify`)
  await expect(guide).toContainText('order_paid:<order id>')
  await expect(eventRows(page)).toHaveCount(0)
})
