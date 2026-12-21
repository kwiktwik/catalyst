import { createProduct, expect, logIn, test } from './helpers'

test('Setup: one click creates a write key, embeds it in the agent prompt, and hides it after reload', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Agentic shop')
  await expect(
    page.getByRole('heading', { name: 'Set up with your agent' }),
  ).toBeVisible()

  await page.getByRole('button', { name: 'Create key & copy prompt' }).click()
  const prompt = page.locator('pre', { hasText: 'Write key: ck_' })
  await expect(prompt).toBeVisible()
  const text = (await prompt.textContent()) ?? ''
  const match = /Write key: (ck_[A-Za-z0-9_-]{43})/.exec(text)
  expect(match?.[1]).toBeTruthy()
  const secret = match?.[1] ?? ''

  expect(text).toContain(`Host: ${new URL(page.url()).origin}`)
  expect(text).toContain(`Product: Agentic shop (${productId})`)
  expect(text).toContain('GET ')
  expect(text).toContain('/v1/ping')
  expect(text).toContain('/v1/track')
  expect(text).toContain('/v1/identify')
  await expect(page.getByText('Key embedded')).toBeVisible()
  await expect(page.getByText('1 active (1 of 5)')).toBeVisible()

  await page.reload()
  expect(await page.content()).not.toContain(secret)
  await expect(page.locator('pre', { hasText: 'Write key: ck_' })).toHaveCount(
    0,
  )
  await expect(page.getByText('1 active (1 of 5)')).toBeVisible()
})
