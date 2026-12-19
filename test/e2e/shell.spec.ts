import { expect, test } from '@playwright/test'

test('the local app shows the Catalyst shell', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Catalyst' })).toBeVisible()
  await expect(page.getByText('The app is running.')).toBeVisible()
})
