import { expect, test } from '@playwright/test'

test('the local app opens on the Log in screen', async ({ page }) => {
  await page.goto('/')
  await expect(
    page.getByRole('heading', { name: 'Log in', exact: true }),
  ).toBeVisible()
  await expect(page.getByText('Catalyst', { exact: true })).toBeVisible()
})
