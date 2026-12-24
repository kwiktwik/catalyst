import type { Locator, Page } from '@playwright/test'
import { expect, test } from './helpers'
import {
  api,
  createRule,
  type LocalReceiver,
  productWithWebhook,
  startLocalReceiver,
  writeKey,
} from './rules-setup'

/**
 * Messages for a waiting and a retrying delivery (KWIK-1728 T2 and T5). Both
 * go through the real local queues; the dev server runs no cron, so each row
 * stays as the first attempt left it.
 */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

type DeliveryJson = {
  id: string
  status: string
  attempts: number
  due_at: string | null
  last_error: string | null
}

async function deliveries(page: Page, productId: string) {
  const listed = await api<{ deliveries: DeliveryJson[] }>(
    page,
    'GET',
    `/api/products/${productId}/deliveries`,
  )
  expect(listed.status).toBe(200)
  return listed.body.deliveries
}

/** Waits until the product's one delivery has this status and attempts, and returns it. */
async function settled(
  page: Page,
  productId: string,
  status: string,
  attempts: number,
): Promise<DeliveryJson> {
  await expect
    .poll(
      async () =>
        (await deliveries(page, productId)).map((d) => [d.status, d.attempts]),
      { timeout: 30_000 },
    )
    .toEqual([[status, attempts]])
  const [delivery] = await deliveries(page, productId)
  if (!delivery) throw new Error('no delivery')
  return delivery
}

/** A time as the Messages screen writes it, in this browser's locale and zone. */
function shownTime(page: Page, iso: string): Promise<string> {
  return page.evaluate(
    (value) =>
      new Date(value).toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    iso,
  )
}

function rowOf(page: Page, user: string): Locator {
  return page.locator('table tbody tr').filter({ hasText: user })
}

/** A row's status label and, under it, the sentence for why. */
function statusOf(row: Locator): Locator {
  return row.locator('td:nth-child(4) > span')
}
function sentenceOf(row: Locator): Locator {
  return row.locator('td:nth-child(4) > p')
}

/** What happened to the open message, one line a step. */
function steps(page: Page): Locator {
  return page.getByRole('list', { name: 'What happened' }).getByRole('listitem')
}

function detail(page: Page, label: string): Locator {
  return page
    .locator('dl dt', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]')
}

async function trackOne(page: Page, key: string, event: string, user: string) {
  const tracked = await page.request.post('/v1/track', {
    headers: { authorization: `Bearer ${key}` },
    data: { event, user_id: user },
  })
  expect(tracked.status()).toBe(202)
}

test('T2: a delivery waiting on a 1 hour rule reads "Scheduled for <time>" on Messages', async ({
  page,
}) => {
  receiver.answer = 200
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  await createRule(page, productId, {
    name: 'Cart reminder',
    event_name: 'cart_abandoned',
    channel_id: channelId,
    wait_seconds: 3600,
    message: { text: 'Your cart' },
  })
  const key = await writeKey(page, productId)
  const before = receiver.arrived.length
  await trackOne(page, key, 'cart_abandoned', 'u_wait')

  const delivery = await settled(page, productId, 'scheduled', 0)
  expect(delivery.due_at).not.toBeNull()
  const at = await shownTime(page, delivery.due_at as string)

  await page.getByRole('link', { name: 'Messages', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/products/${productId}/messages$`))
  const row = rowOf(page, 'u_wait')
  await expect(statusOf(row)).toHaveText('Scheduled')
  await expect(sentenceOf(row)).toHaveText(`Scheduled for ${at}.`)
  await row.locator('td:nth-child(1)').click()
  await expect(steps(page).last()).toHaveText(`${at}Due to send`)
  expect(receiver.arrived.length).toBe(before)
})

test('T5: a retrying delivery shows the next time, "attempt 2 of 6" and the error on Messages', async ({
  page,
}) => {
  receiver.answer = 200
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  // Connected while the receiver answers 200; from now on it answers 503.
  receiver.answer = 503
  await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi' },
  })
  const key = await writeKey(page, productId)
  await trackOne(page, key, 'signed_up', 'u_retry')

  const delivery = await settled(page, productId, 'scheduled', 1)
  expect(delivery.last_error).toContain('503')
  const at = await shownTime(page, delivery.due_at as string)

  await page.getByRole('link', { name: 'Messages', exact: true }).click()
  const row = rowOf(page, 'u_retry')
  await expect(statusOf(row)).toHaveText('Scheduled')
  const sentence = sentenceOf(row)
  await expect(sentence).toHaveText(
    `Retrying at ${at}, attempt 2 of 6. Last error: ${delivery.last_error}`,
  )
  await expect(sentence).toContainText('attempt 2 of 6')
  await expect(sentence).toContainText('503')
  await row.locator('td:nth-child(1)').click()
  await expect(steps(page).last()).toHaveText(`${at}Attempt 2 is due`)
  await expect(detail(page, 'Attempts')).toHaveText('1')
  receiver.answer = 200
})
