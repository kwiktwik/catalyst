import type { Page } from '@playwright/test'
import { chooseMore, expect, test } from './helpers'
import {
  api,
  createRule,
  type LocalReceiver,
  productWithWebhook,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/** Pausing a rule and a flow on the screens (docs/RULES.md, "Pause"), on the port 5175 dev server. */

test.use({ actionTimeout: 10_000 })

let receiver: LocalReceiver

test.beforeEach(async () => {
  receiver = await startLocalReceiver()
})

test.afterEach(async () => {
  await receiver.close()
})

const texts = () =>
  receiver.arrived
    .map(({ body }) => JSON.parse(body) as { text?: string; user?: unknown })
    .flatMap(({ text, user }) => (user && text ? [text] : []))

async function track(page: Page, productId: string, event: string) {
  const key = await writeKey(page, productId)
  const response = await page.request.post('/v1/track', {
    headers: { authorization: `Bearer ${key}` },
    data: { event, user_id: 'u_1' },
  })
  expect(response.status()).toBe(202)
}

const resume = async (page: Page) => {
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('more than 24 hours late')
  await dialog.getByRole('button', { name: 'Resume' }).click()
  await expect(dialog).toHaveCount(0)
}

const cron = (page: Page) =>
  page.request.get('/cdn-cgi/handler/scheduled?cron=*+*+*+*+*')

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } })

    test('a paused rule holds its message, says so, and sends it on resume', async ({
      page,
    }) => {
      const { productId, channelId } = await productWithWebhook(
        page,
        receiver.url,
      )
      const base = `/products/${productId}`
      const { id } = await createRule(page, productId, {
        name: 'Order paid',
        event_name: 'order_paid',
        channel_id: channelId,
        message: { text: 'Thank you' },
      })
      await page.goto(`${base}/rules/${id}`)
      await page.getByRole('button', { name: 'Pause' }).click()
      await expect(page.getByText('This rule is paused.')).toBeVisible()
      await check(page, 'rule paused', size)
      await track(page, productId, 'order_paid')

      await page.goto(`${base}/messages`)
      await expect(
        page.getByText('Held, because its rule is paused.').first(),
      ).toBeVisible({ timeout: 30_000 })
      expect(texts()).toEqual([])

      await page.goto(`${base}/flows`)
      await expect(page.getByText('Paused', { exact: true })).toBeVisible()
      await chooseMore(page, 'Order paid', 'Resume')
      await resume(page)
      await expect(page.getByText('Paused', { exact: true })).toHaveCount(0)
      await cron(page)
      await expect.poll(texts, { timeout: 30_000 }).toEqual(['Thank you'])
    })

    test('a flow is paused and resumed in its builder', async ({ page }) => {
      const { productId, channelId } = await productWithWebhook(
        page,
        receiver.url,
      )
      const flows = `/api/products/${productId}/flows`
      const made = await api<{ flow: { id: string } }>(page, 'POST', flows, {
        name: 'Cart reminder',
        draft: {
          trigger: { event: 'cart_abandoned' },
          steps: [
            {
              id: 's1',
              type: 'message',
              channel_id: channelId,
              message: { text: 'Come back' },
            },
          ],
        },
      })
      const { id } = made.body.flow
      const live = await api(page, 'POST', `${flows}/${id}/publish`, {})
      expect(live.status).toBe(200)

      await page.goto(`/products/${productId}/flows/${id}`)
      await chooseMore(page, 'Cart reminder', 'Pause')
      const paused = page.getByText('This flow is paused.')
      await expect(paused).toBeVisible()
      await check(page, 'flow paused', size)
      await page.getByRole('button', { name: 'Resume' }).click()
      await resume(page)
      await expect(paused).toHaveCount(0)
    })
  })
}
