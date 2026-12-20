import { createProduct, expect, signUp, test } from './helpers'

test('R4: the new key is shown once; after a reload only its last 4 are on the page', async ({
  page,
}) => {
  await signUp(page)
  await createProduct(page, 'Shop')
  await expect(
    page.getByRole('heading', { name: 'No write keys yet' }),
  ).toBeVisible()

  await page.getByRole('button', { name: 'Create key' }).click()
  await page.getByLabel('Key name').fill('Production server')
  await page.getByRole('button', { name: 'Create key' }).click()

  const shown = page.locator('code', { hasText: /^ck_/ })
  await expect(shown).toBeVisible()
  const key = (await shown.textContent()) ?? ''
  expect(key).toMatch(/^ck_[A-Za-z0-9_-]{43}$/)
  await expect(page.getByText('It will not be shown again.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible()

  const last4 = key.slice(-4)
  await page.reload()
  await expect(page.getByText('Production server')).toBeVisible()
  await expect(page.getByText(`ck_…${last4}`)).toBeVisible()
  expect(await page.content()).not.toContain(key)
  await expect(page.locator('code', { hasText: /^ck_/ })).toHaveCount(0)
})
