import { createProduct, expect, logIn, test } from './helpers'

/** KWIK-1734 T6 (R6): "Delete product" on the Settings screen. */

test('T6: a wrong name keeps the button disabled; the right name removes the product from the list', async ({
  page,
}) => {
  await logIn(page)
  await createProduct(page, 'Green kettle shop')
  const id = await createProduct(page, 'Blue kettle shop')
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page).toHaveURL(`/products/${id}/settings`)

  const name = page.getByLabel(/to confirm$/)
  const button = page.getByRole('button', { name: 'Delete product' })
  await expect(button).toBeDisabled()
  for (const wrong of [
    'Green kettle shop',
    'blue kettle shop',
    'Blue kettle sho',
    'Blue kettle shop ',
  ]) {
    await name.fill(wrong)
    await expect(button, `typed "${wrong}"`).toBeDisabled()
  }
  // Enter in the field does not get past the disabled button.
  await name.press('Enter')
  await expect(page).toHaveURL(`/products/${id}/settings`)

  await name.fill('Blue kettle shop')
  await expect(button).toBeEnabled()
  await button.click()

  await expect(page).toHaveURL('/products')
  await expect(
    page.getByRole('link', { name: /Green kettle shop/ }),
  ).toBeVisible()
  await expect(page.getByText('Blue kettle shop')).toHaveCount(0)
  await page.reload()
  await expect(
    page.getByRole('link', { name: /Green kettle shop/ }),
  ).toBeVisible()
  await expect(page.getByText('Blue kettle shop')).toHaveCount(0)

  expect((await page.request.get(`/api/products/${id}`)).status()).toBe(404)
})
