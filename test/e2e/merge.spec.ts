import { createProduct, expect, logIn, test } from './helpers'
import { createWriteKey, eventRows, sendEvents, waitForStored } from './ingest'

/** KWIK-2552: "Merge into another person…" on a person's page (docs/MERGE.md). */

test('a person types the other id, reads what will move, and merges', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  const key = await createWriteKey(page, productId)
  await sendEvents(page.request, key, [
    {
      event: 'cart_abandoned',
      user_id: 'guest_1',
      traits: { first_name: 'Guest', city: 'Pune' },
    },
    { event: 'signed_up', user_id: 'u_42', traits: { first_name: 'Asha' } },
  ])
  await waitForStored(page.request, productId, 2)

  await page.goto(`/products/${productId}/people/guest_1`)
  await page.getByRole('button', { name: 'Merge into another person…' }).click()
  const drawer = page.getByRole('dialog')
  const other = drawer.getByLabel('User id of the other person')
  const show = drawer.getByRole('button', { name: 'Show what will move' })
  const confirm = drawer.getByRole('button', { name: 'Merge for good' })

  await other.fill('u_4')
  await show.click()
  await expect(drawer.getByRole('alert')).toContainText('u_4')
  await expect(confirm).toHaveCount(0)

  await other.fill('u_42')
  await show.click()
  const moves = drawer.getByRole('region', { name: 'What will move' })
  await expect(moves).toContainText('1 event, 0 messages')
  await expect(moves).toContainText('city')
  await expect(moves).toContainText('first_name')
  // Another id needs another look before it can be confirmed.
  await other.fill('u_421')
  await expect(confirm).toHaveCount(0)
  await other.fill('u_42')
  await show.click()
  await confirm.click()

  await expect(page).toHaveURL(`/products/${productId}/people/u_42`)
  await expect(drawer).toHaveCount(0)
  await expect(page.getByText('Merged into this person: guest_1')).toBeVisible()
  await expect(eventRows(page)).toHaveCount(2)
  await expect(page.getByText('"first_name": "Asha"')).toBeVisible()
  await expect(page.getByText('"city": "Pune"')).toBeVisible()

  // A saved link to the old id leads to the person.
  await page.goto(`/products/${productId}/people/guest_1`)
  await expect(page).toHaveURL(`/products/${productId}/people/u_42`)
  await page.goto(`/products/${productId}/agents`)
  await expect(page.getByText('Merged guest_1 into u_42')).toBeVisible()
})
