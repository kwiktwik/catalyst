import type { Page } from '@playwright/test'
import { expect, test } from './helpers'
import { sendEvents, waitForStored } from './ingest'
import {
  api,
  createRule,
  type LocalReceiver,
  listRules,
  productWithWebhook,
  startLocalReceiver,
  writeKey,
} from './rules-setup'

/** KWIK-2169: from an event to the reason a message went out or did not, on the screens. */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

function drawer(page: Page) {
  return page.getByRole('dialog')
}

/** Waits until every message of the product has ended, and returns how many there are. */
async function ended(page: Page, productId: string, count: number) {
  await expect
    .poll(
      async () => {
        const { body } = await api<{ deliveries: { status: string }[] }>(
          page,
          'GET',
          `/api/products/${productId}/deliveries`,
        )
        return body.deliveries.filter(({ status }) =>
          ['sent', 'skipped', 'failed'].includes(status),
        ).length
      },
      { timeout: 30_000 },
    )
    .toBe(count)
}

test('an event says why nothing was sent, a replay after a new rule sends once, and the drawer follows', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  const big = await createRule(page, productId, {
    name: 'Big spender',
    event_name: 'order_paid',
    conditions: [{ path: 'properties.total', op: 'gte', value: 1000 }],
    channel_id: channelId,
    message: { text: 'Thank you' },
  })
  const key = await writeKey(page, productId)
  receiver.arrived.length = 0
  const signup = { event: 'signed_up', user_id: 'u_1', event_id: 'signup:1' }
  await sendEvents(page.request, key, [
    { event: 'order_paid', user_id: 'u_1', properties: { total: 200 } },
    signup,
  ])
  await waitForStored(page.request, productId, 2)

  await page.goto(`/products/${productId}/events`)
  await page.getByRole('button', { name: 'order_paid' }).click()
  await expect(drawer(page)).toContainText(
    'Big spender: not sent. properties.total was 200, needs at least 1000.',
  )
  await drawer(page).getByRole('link', { name: 'Open rule' }).click()
  await expect(page).toHaveURL(`/products/${productId}/rules/${big.id}`)

  // No listener: the link starts a rule for this event.
  await page.goto(`/products/${productId}/events`)
  await page.getByRole('button', { name: 'signed_up' }).click()
  await expect(drawer(page)).toContainText(
    'No rule or flow listens to signed_up.',
  )
  await drawer(page).getByRole('link', { name: 'Create one' }).click()
  await expect(page).toHaveURL(
    `/products/${productId}/rules/new?event=signed_up`,
  )
  await expect(page.getByLabel('Name', { exact: true })).toBeVisible()
  expect(
    await page
      .locator('input, select')
      .evaluateAll((fields) =>
        fields.map((field) => (field as unknown as { value: string }).value),
      ),
  ).toContain('signed_up')

  // With the drawer open, the rule is made and the same event comes again.
  await page.goto(`/products/${productId}/events`)
  await page.getByRole('button', { name: 'signed_up' }).click()
  await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hello\nand welcome' },
  })
  await sendEvents(page.request, key, [signup, signup])
  await expect(drawer(page)).toContainText('Welcome: matched.', {
    timeout: 20_000,
  })
  await ended(page, productId, 1)
  expect(receiver.arrived).toHaveLength(1)
  await drawer(page)
    .getByRole('link', { name: /^Message: / })
    .click()
  await expect(page).toHaveURL(
    new RegExp(`/products/${productId}/messages/dlv_[0-9a-f]{32}$`),
  )
  await expect(drawer(page)).toContainText(
    'Accepted by the provider, no delivery report',
  )
  // The list behind it shows the first line of the message.
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(page).toHaveURL(`/products/${productId}/messages`)
  await expect(page.locator('tbody tr td:nth-child(2)')).toHaveText('Hello')
})

test('a skipped message has a page with its steps, the reason and a fix that opens the right place', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
  })
  const [rule] = await listRules(page, productId)
  const key = await writeKey(page, productId)
  await sendEvents(page.request, key, [
    { event: 'signed_up', user_id: 'u_1', traits: { first_name: 'Asha' } },
    { event: 'signed_up', user_id: 'u_3' },
  ])
  await ended(page, productId, 2)

  // The filters apply as they are chosen, and stay in the address.
  await page.goto(`/products/${productId}/messages`)
  const rows = page.locator('tbody tr')
  await expect(rows).toHaveCount(2)
  await page.getByLabel('Person').fill('u_3')
  await expect(page).toHaveURL(/\?user_id=u_3$/)
  await expect(rows).toHaveCount(1)
  const today = await page.evaluate(() => {
    const now = new Date()
    const two = (value: number) => String(value).padStart(2, '0')
    return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
  })
  await page.getByLabel('To date').fill('2020-01-01')
  await expect(page.getByText('No messages match these filters.')).toBeVisible()
  await page.getByLabel('To date').fill(today)
  await page.getByLabel('From date').fill(today)
  await expect(rows).toHaveCount(1)
  await page.reload()
  await expect(rows).toHaveCount(1)
  await expect(page.getByLabel('Person')).toHaveValue('u_3')
  await expect(page.getByLabel('To date')).toHaveValue(today)

  await page.getByRole('button', { name: 'u_3' }).click()
  await expect(page).toHaveURL(/\/messages\/dlv_[0-9a-f]{32}\?user_id=u_3&/)
  await page.reload()
  const open = drawer(page)
  await expect(open).toContainText(
    'The message uses {{ user.traits.first_name }}, this user has no value for it, and it has no default.',
  )
  await expect(open).toContainText(
    'Add a default, like {{ user.traits.first_name | default: "there" }}.',
  )
  await expect(
    open.getByRole('list', { name: 'What happened' }).getByRole('listitem'),
  ).toContainText(['signed_up received', 'Matched "Welcome"', 'Skipped'])

  // Closing goes back to the filtered list.
  await page.keyboard.press('Escape')
  await expect(open).toHaveCount(0)
  await expect(page).toHaveURL(/\/messages\?user_id=u_3&/)
  await expect(rows).toHaveCount(1)
  await page.getByRole('button', { name: 'Clear' }).click()
  await expect(rows).toHaveCount(2)
  await expect(page).toHaveURL(`/products/${productId}/messages`)

  await page.getByRole('button', { name: 'u_3' }).click()
  await open.getByRole('link', { name: 'Edit message' }).click()
  await expect(page).toHaveURL(`/products/${productId}/rules/${rule?.id}`)
})

test('People finds a person, whose timeline holds events, messages and unsubscribes', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hello' },
  })
  const key = await writeKey(page, productId)
  await sendEvents(page.request, key, [
    { event: 'signed_up', user_id: 'asha', traits: { email: 'a@example.com' } },
    { event: 'signed_up', user_id: 'ravi' },
  ])
  await ended(page, productId, 2)

  await page.goto(`/products/${productId}/home`)
  await page.getByRole('link', { name: 'People', exact: true }).click()
  const rows = page.locator('tbody tr')
  await expect(rows).toHaveCount(2)
  const search = page.getByRole('searchbox')
  await search.fill('ash')
  await expect(rows).toHaveCount(1)
  await search.fill('a@example.com')
  await expect(page).toHaveURL(/\?search=a%40example\.com$/)
  await expect(rows).toHaveCount(1)
  await page.getByRole('link', { name: 'asha' }).click()

  await expect(rows).toHaveCount(2)
  await page.getByRole('switch', { name: 'Gets email messages' }).click()
  await expect(rows.locator('td:nth-child(1)')).toHaveText([
    'Unsubscribed',
    'Message: Welcome',
    'signed_up',
  ])
  await rows.nth(1).getByRole('button').click()
  await expect(drawer(page)).toContainText('Matched "Welcome"')
  await page.keyboard.press('Escape')
  await rows.nth(2).getByRole('button').click()
  await expect(drawer(page)).toContainText('Welcome: matched.')
})
