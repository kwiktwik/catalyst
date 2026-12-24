import { countAccounts, expect, fillLogin, logIn, test } from './helpers'

test('R2: log out, then log in again as the same account', async ({ page }) => {
  const email = await logIn(page)
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  await expect(page.getByText(email)).toHaveCount(0)

  await fillLogin(page, email.toUpperCase())
  await expect(
    page.getByRole('heading', { name: 'What is your product called?' }),
  ).toBeVisible()
  await expect(page.getByText(email)).toBeVisible()
  expect(countAccounts(email)).toBe(1)
})

test('R2: a failed sign-in at the provider comes back to Log in with its sentence', async ({
  page,
}) => {
  await page.goto('/login/return/kwiktwik#thecurio_error=cancelled')
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  // LOGIN_PROVIDERS is "dev" locally, so kwiktwik is not set up here.
  await expect(page.getByRole('alert')).toHaveText(
    'This way to log in is not set up on this Catalyst.',
  )
  await expect(page).toHaveURL(/\/login\?error=/)
})
