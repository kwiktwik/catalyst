import { createProduct, expect, logIn, test } from './helpers'

test('R3: create a product, rename it, and see the new name in the list', async ({
  page,
}) => {
  await logIn(page)
  const id = await createProduct(page, 'Blue kettle shop')
  await expect(
    page.getByRole('button', { name: /^Blue kettle shop/ }),
  ).toBeVisible()

  await page.getByRole('link', { name: 'Settings' }).click()
  await page.getByLabel('Product name').fill('Green kettle shop')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(
    page.getByRole('button', { name: /^Green kettle shop/ }),
  ).toBeVisible()

  await page.goto('/products')
  const row = page.getByRole('link', { name: /Green kettle shop/ })
  await expect(row).toBeVisible()
  await expect(row).toHaveAttribute('href', `/products/${id}/home`)
  await expect(page.getByText('Blue kettle shop')).toHaveCount(0)
})
