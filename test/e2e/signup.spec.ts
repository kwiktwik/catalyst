import {
  countAccounts,
  expect,
  fillLogin,
  logIn,
  newEmail,
  test,
} from './helpers'

test('4.1: the first login asks for the name of the product, then opens Home', async ({
  page,
}) => {
  const email = await logIn(page)
  await expect(page).toHaveURL(/\/products$/)
  await expect(
    page.getByRole('heading', { name: 'What is your product called?' }),
  ).toBeVisible()
  await expect(page.locator('main').getByRole('textbox')).toHaveCount(1)
  await expect(page.locator('main').getByRole('button')).toHaveCount(1)
  await expect(page.getByText(email)).toBeVisible()
  expect(countAccounts(email)).toBe(1)

  await page.getByRole('button', { name: 'Create product' }).click()
  await expect(page.locator('#field-name-error')).not.toHaveText('')
  await page.getByLabel('Product name').fill('Demo shop')
  await page.getByRole('button', { name: 'Create product' }).click()
  await expect(page).toHaveURL(/\/products\/prod_[^/]+\/home$/)
  await expect(
    page.getByRole('heading', { name: 'Demo shop', level: 1 }),
  ).toBeVisible()
  await expect(page.getByText('0 of 5 done')).toBeVisible()
})

test('R1: not-an-email shows its sentence under Email and creates no account', async ({
  page,
}) => {
  await page.goto('/login')
  await fillLogin(page, 'not-an-email')
  await expect(page.locator('#field-email-error')).toHaveText(
    'Enter a valid email address.',
  )
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  expect(countAccounts('not-an-email')).toBe(0)
})

test('R1: /signup opens Log in', async ({ page }) => {
  await page.goto('/signup')
  await expect(page).toHaveURL(/\/login$/)
  expect(countAccounts(newEmail())).toBe(0)
})
