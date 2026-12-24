import type { Page } from '@playwright/test'
import { expect, test } from './helpers'
import {
  type LocalReceiver,
  listRules,
  productWithWebhook,
  startLocalReceiver,
} from './rules-setup'

/** The rule editor's wait and "unless" (KWIK-1728 T1, for KWIK-1727 R1). */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

const tooLong = 'A wait is at most 30 days. Choose 30 days or less.'

async function openRules(page: Page, productId: string, unsaved?: 'leave') {
  await page.getByRole('link', { name: 'Rules', exact: true }).click()
  if (unsaved) await page.getByRole('button', { name: 'Leave' }).click()
  await expect(page).toHaveURL(new RegExp(`/products/${productId}/rules$`))
}

function ruleItem(page: Page, name: string) {
  return page
    .getByRole('listitem')
    .filter({ has: page.getByText(name, { exact: true }) })
}

/** The error line under the wait field. */
function waitError(page: Page) {
  return page
    .locator('div')
    .filter({ has: page.locator('#field-wait_seconds') })
    .filter({ has: page.getByRole('alert') })
    .last()
    .getByRole('alert')
}

test('T1: a rule saved with a 3 day wait and an unless event shows both after a reload; 31 days shows the sentence and is not saved', async ({
  page,
}) => {
  const { productId } = await productWithWebhook(page, receiver.url)
  await openRules(page, productId)

  // Create with "3 days" and "unless order_paid".
  await page.getByRole('link', { name: 'New rule' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Cart reminder')
  await page.getByLabel('When this event arrives').fill('cart_abandoned')
  await page.getByLabel('Wait before sending').fill('3')
  await page.getByLabel('Wait unit').selectOption('days')
  await page.getByLabel('Unless this event happens').fill('order_paid')
  await page.getByLabel('Text').fill('Your cart is waiting')
  await page.getByRole('button', { name: 'Create rule' }).click()
  await page.getByRole('link', { name: 'Back to rules' }).click()

  const summary =
    'When cart_abandoned, every time, send through Orders hook after 3 days, unless order_paid happens before then'
  await expect(ruleItem(page, 'Cart reminder')).toContainText(summary)

  // A reload reads both back from the server.
  await page.reload()
  const item = ruleItem(page, 'Cart reminder')
  await expect(item).toContainText(summary)
  const [saved] = await listRules(page, productId)
  expect(saved).toMatchObject({
    name: 'Cart reminder',
    wait_seconds: 3 * 86_400,
    unless_event: 'order_paid',
  })

  // The editor opens with both.
  await item.getByRole('link', { name: 'Edit' }).click()
  await expect(page.getByLabel('Wait before sending')).toHaveValue('3')
  await expect(page.getByLabel('Wait unit')).toHaveValue('days')
  await expect(page.getByLabel('Unless this event happens')).toHaveValue(
    'order_paid',
  )

  // 31 days on an existing rule: the sentence at the field, nothing saved.
  await page.getByLabel('Wait before sending').fill('31')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(waitError(page)).toHaveText(tooLong)
  await expect(page.locator('#field-wait_seconds')).toHaveAttribute(
    'aria-invalid',
    'true',
  )
  expect((await listRules(page, productId))[0]?.wait_seconds).toBe(3 * 86_400)
  await openRules(page, productId, 'leave')
  await expect(ruleItem(page, 'Cart reminder')).toContainText(summary)

  // 31 days on a new rule: the sentence, and no second rule.
  await page.getByRole('link', { name: 'New rule' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Too long')
  await page.getByLabel('When this event arrives').fill('cart_abandoned')
  await page.getByLabel('Wait before sending').fill('31')
  await page.getByLabel('Wait unit').selectOption('days')
  await page.getByLabel('Text').fill('Late')
  await page.getByRole('button', { name: 'Create rule' }).click()
  await expect(waitError(page)).toHaveText(tooLong)
  const rules = await listRules(page, productId)
  expect(rules.map((r) => r.name)).toEqual(['Cart reminder'])
})
