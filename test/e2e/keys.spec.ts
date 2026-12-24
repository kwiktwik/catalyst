import { createProduct, expect, logIn, test } from './helpers'

test('R4: the new key is embedded in the agent prompt once; after a reload only its last 4 are on the page', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  await page.goto(`/products/${productId}/settings/keys`)
  await expect(
    page.getByRole('heading', { name: 'No write keys yet' }),
  ).toBeVisible()

  await page.getByRole('button', { name: 'Create key', exact: true }).click()
  await expect(
    page.getByText('Name it after the server that will use it'),
  ).toBeVisible()
  await page.getByLabel('Key name').fill('Production server')
  await page.getByRole('button', { name: 'Create key', exact: true }).click()

  const shown = page.locator('code', { hasText: /^ck_/ })
  await expect(shown).toBeVisible()
  const key = (await shown.textContent()) ?? ''
  expect(key).toMatch(/^ck_[A-Za-z0-9_-]{43}$/)
  await expect(page.getByText('It will not be shown again')).toBeVisible()
  await expect(
    page.locator('pre', { hasText: `Write key: ${key}` }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy prompt' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy key' })).toBeVisible()
  await page.getByRole('link', { name: 'Open Events' }).click()
  await expect(
    page.getByRole('heading', { name: 'No events yet' }),
  ).toBeVisible()
  await expect(page.getByText('For your agent')).toBeVisible()

  const last4 = key.slice(-4)
  await page.goBack()
  await page.reload()
  await expect(page.getByText('Production server')).toBeVisible()
  await expect(page.getByText(`ck_…${last4}`)).toBeVisible()
  expect(await page.content()).not.toContain(key)
  await expect(page.locator('code', { hasText: /^ck_/ })).toHaveCount(0)
})
