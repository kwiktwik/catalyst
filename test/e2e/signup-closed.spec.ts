import { expect, test } from './helpers'

// Runs against the second dev server, started with ALLOW_SIGNUP "false" (playwright.config.ts).
test('R7: with ALLOW_SIGNUP "false" the Sign up screen says sign-up is closed', async ({
  page,
}) => {
  await page.goto('/signup')
  await expect(
    page.getByRole('heading', { name: 'Sign up', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText(
      'Sign-up is closed. Ask the owner of this Catalyst for an account.',
    ),
  ).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Create account' }),
  ).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible()
})
