import {
  expect,
  fillAuthForm,
  newEmail,
  password,
  signUp,
  test,
} from './helpers'

test('R2: log out, then log in again', async ({ page }) => {
  const email = await signUp(page)
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  await expect(page.getByText(email)).toHaveCount(0)

  await fillAuthForm(page, email, password, 'Log in')
  await expect(
    page.getByRole('heading', { name: 'Products', exact: true }),
  ).toBeVisible()
  await expect(page.getByText(email)).toBeVisible()
})

test('R2: a wrong password and an unknown email show the identical message', async ({
  page,
}) => {
  const email = await signUp(page)
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()

  const messageArea = page.locator('form')

  await fillAuthForm(page, email, 'not the password at all', 'Log in')
  const wrong = page.getByRole('alert')
  await expect(wrong).toHaveCount(1)
  const wrongText = await wrong.textContent()
  const wrongForm = await messageArea.innerText()

  await page.reload()
  await fillAuthForm(page, newEmail(), 'not the password at all', 'Log in')
  const unknown = page.getByRole('alert')
  await expect(unknown).toHaveCount(1)
  expect(await unknown.textContent()).toBe(wrongText)
  expect(await messageArea.innerText()).toBe(wrongForm)
  expect(wrongText).toBe('The email or password is wrong.')
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
})
