import {
  countAccounts,
  expect,
  fillLogin,
  logIn,
  newEmail,
  test,
} from './helpers'

test('R1: the first login lands on an empty Products screen with one Create product button', async ({
  page,
}) => {
  const email = await logIn(page)
  await expect(page).toHaveURL(/\/products$/)
  await expect(
    page.getByRole('heading', { name: 'No products yet' }),
  ).toBeVisible()
  await expect(
    page.getByText('A product is one app or site of yours.'),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Create product' }),
  ).toHaveCount(1)
  await expect(page.getByText(email)).toBeVisible()
  expect(countAccounts(email)).toBe(1)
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
