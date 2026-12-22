import type { Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import { createWriteKey, eventRows, sendEvents, waitForStored } from './ingest'

/** KWIK-1734 T5 (R5): "Delete this user" on the User page. */

/** Presses the button, answers the confirm, and returns what it asked. */
async function pressDelete(page: Page, answer: 'accept' | 'dismiss') {
  const asked = page.waitForEvent('dialog').then(async (dialog) => {
    expect(dialog.type()).toBe('confirm')
    await dialog[answer]()
    return dialog.message()
  })
  await page.getByRole('button', { name: 'Delete this user' }).click()
  return asked
}

test('T5: cancelling the confirm deletes nothing; confirming shows the empty state', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  const key = await createWriteKey(page, productId)
  await sendEvents(page.request, key, [
    { event: 'signed_up', user_id: 'u_42', traits: { first_name: 'Asha' } },
    { event: 'cart_abandoned', user_id: 'u_42' },
    { event: 'signed_up', user_id: 'u_7' },
  ])
  await waitForStored(page.request, productId, 3)

  const deletes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'DELETE') deletes.push(request.url())
  })
  const path = `/products/${productId}/users/u_42`
  const empty = page.getByRole('heading', { name: 'No such user yet' })
  await page.goto(path)
  await expect(eventRows(page)).toHaveCount(2)

  expect(await pressDelete(page, 'dismiss')).toContain('u_42')
  await page.reload()
  await expect(eventRows(page)).toHaveCount(2)
  await expect(page.getByText('"first_name": "Asha"')).toBeVisible()
  await expect(empty).toHaveCount(0)
  expect(deletes).toEqual([])

  await pressDelete(page, 'accept')
  await expect(empty).toBeVisible()
  await expect(eventRows(page)).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(deletes).toHaveLength(1)
  await page.reload()
  await expect(empty).toBeVisible()

  // The other user is still there.
  await page.goto(`/products/${productId}/users/u_7`)
  await expect(eventRows(page)).toHaveCount(1)
})
