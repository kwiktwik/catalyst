import { createProduct, expect, signUp, test } from './helpers'
import { createWriteKey, eventRows, sendEvents, waitForStored } from './ingest'

test('R7: clicking a user id opens that user with traits and events', async ({
  page,
}) => {
  await signUp(page)
  const productId = await createProduct(page, 'Shop')
  const key = await createWriteKey(page, productId)

  const identify = await page.request.post('/v1/identify', {
    headers: { authorization: `Bearer ${key}` },
    data: { user_id: 'u_42', traits: { email: 'asha@example.com' } },
  })
  expect(identify.status()).toBe(200)
  await sendEvents(page.request, key, [
    {
      event: 'cart_abandoned',
      user_id: 'u_42',
      event_id: 'cart:1',
      traits: { first_name: 'Asha' },
    },
    { event: 'signed_up', user_id: 'u_42', event_id: 'signup:42' },
    { event: 'signed_up', user_id: 'u_7', event_id: 'signup:7' },
  ])
  await waitForStored(page.request, productId, 3)

  await page.goto(`/products/${productId}/events`)
  await expect(eventRows(page)).toHaveCount(3)
  await page.getByRole('link', { name: 'u_42' }).first().click()

  await expect(page).toHaveURL(`/products/${productId}/users/u_42`)
  await expect(page.getByRole('heading', { name: 'u_42' })).toBeVisible()
  await expect(page.getByText('"email": "asha@example.com"')).toBeVisible()
  await expect(page.getByText('"first_name": "Asha"')).toBeVisible()
  await expect(eventRows(page)).toHaveCount(2)
  await expect(eventRows(page).filter({ hasText: 'u_7' })).toHaveCount(0)
})

test('R7: an unknown user id shows the empty state, not an error', async ({
  page,
}) => {
  await signUp(page)
  const productId = await createProduct(page, 'Shop')
  await page.goto(`/products/${productId}/users/nobody_here`)
  await expect(
    page.getByRole('heading', { name: 'No such user yet' }),
  ).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})
