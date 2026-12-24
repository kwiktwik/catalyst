import { createProduct, expect, logIn, test } from './helpers'

test('R9: a product URL opened while logged out shows Log in', async ({
  page,
}) => {
  await logIn(page)
  const id = await createProduct(page, 'Shop')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()

  await page.goto(`/products/${id}/settings/keys`)
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByText('Shop')).toHaveCount(0)
})
