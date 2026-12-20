import {
  countAccounts,
  expect,
  fillAuthForm,
  newEmail,
  password,
  signUp,
  test,
} from './helpers'

test('R1: sign up lands on an empty Products screen with one Create product button', async ({
  page,
}) => {
  const email = await signUp(page)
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

test('R1: a 9-character password shows its sentence under Password and creates no account', async ({
  page,
}) => {
  const email = newEmail()
  await page.goto('/signup')
  await fillAuthForm(page, email, '123456789', 'Create account')
  await expect(page.locator('#field-password-error')).toHaveText(
    'Use a password of at least 10 characters.',
  )
  await expect(page.locator('#field-email-error')).toHaveText('')
  await expect(
    page.getByRole('heading', { name: 'Sign up', exact: true }),
  ).toBeVisible()
  expect(countAccounts(email)).toBe(0)
})

test('R1: not-an-email shows its sentence under Email and creates no account', async ({
  page,
}) => {
  await page.goto('/signup')
  await fillAuthForm(page, 'not-an-email', password, 'Create account')
  await expect(page.locator('#field-email-error')).toHaveText(
    'Enter a valid email address.',
  )
  await expect(
    page.getByRole('heading', { name: 'Sign up', exact: true }),
  ).toBeVisible()
  expect(countAccounts('not-an-email')).toBe(0)
})

test('R1: a second sign-up with the same email shows its sentence under Email and creates no account', async ({
  page,
}) => {
  const email = await signUp(page)
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()

  await page.goto('/signup')
  await fillAuthForm(
    page,
    email.toUpperCase(),
    'another good password',
    'Create account',
  )
  await expect(page.locator('#field-email-error')).toHaveText(
    'An account with this email already exists. Log in instead.',
  )
  await expect(
    page.getByRole('heading', { name: 'Sign up', exact: true }),
  ).toBeVisible()
  expect(countAccounts(email)).toBe(1)
})
