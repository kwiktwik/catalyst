import { expect, test } from './helpers'

// Runs against the second dev server, started with ALLOW_SIGNUP "false" (playwright.config.ts).
// Its D1 is empty, so this checks the screen only; test/auth.test.ts R7 checks the 403.
test('R7: with ALLOW_SIGNUP "false" the Log in screen says sign-up is closed', async ({
  page,
}) => {
  await page.goto('/login')
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText(
      'Sign-up is closed. Only people who already have an account can log in.',
    ),
  ).toBeVisible()
})
