import { createProduct, expect, signUp, test } from './helpers'

test('R3: create a product, rename it, and see the new name in the list', async ({
  page,
}) => {
  await signUp(page)
  const id = await createProduct(page, 'Blue kettle shop')
  await expect(
    page.getByRole('heading', { name: 'Blue kettle shop' }),
  ).toBeVisible()

  await page.getByRole('button', { name: 'Rename' }).click()
  await page.getByLabel('Product name').fill('Green kettle shop')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(
    page.getByRole('heading', { name: 'Green kettle shop' }),
  ).toBeVisible()

  await page.goto('/products')
  const row = page.getByRole('link', { name: /Green kettle shop/ })
  await expect(row).toBeVisible()
  await expect(row).toHaveAttribute('href', `/products/${id}/keys`)
  await expect(page.getByText('Blue kettle shop')).toHaveCount(0)
})
