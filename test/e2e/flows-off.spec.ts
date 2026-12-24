import { expect, test } from './helpers'
import {
  createRule,
  type LocalReceiver,
  productWithWebhook,
  startLocalReceiver,
} from './rules-setup'
import { check, sizes } from './screen-check'

/** KWIK-2177 11.4: the dev server on port 5176 has flows switched off. Rules are as they were, and nothing leads to a flow. */

test.use({ actionTimeout: 10_000 })

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } })

    test('with flows switched off the menu has Rules, and an address of a flow leads there', async ({
      page,
    }) => {
      const { productId, channelId } = await productWithWebhook(
        page,
        receiver.url,
      )
      const rules = `/products/${productId}/rules`
      await expect(page.getByText('1 of 5 done')).toBeVisible()
      await expect(page.getByRole('link', { name: /flow/i })).toHaveCount(0)

      await page.getByRole('link', { name: 'Rules', exact: true }).click()
      await expect(page).toHaveURL(rules)
      await expect(
        page.getByRole('heading', { name: 'No rules yet' }),
      ).toBeVisible()
      await check(page, 'rules empty', size)
      await page.getByRole('link', { name: 'New rule' }).click()
      await expect(page).toHaveURL(`${rules}/new`)

      await createRule(page, productId, {
        name: 'Welcome',
        event_name: 'signed_up',
        channel_id: channelId,
        message: { text: 'Hi' },
      })
      for (const path of ['flows?a=1', 'flows/new?a=1', 'flows/flow_1?a=1']) {
        await page.goto(`/products/${productId}/${path}`)
        await expect(page).toHaveURL(`${rules}?a=1`)
      }
      await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible()
      await expect(
        page.getByRole('link', { name: 'Rules', exact: true }),
      ).toHaveAttribute('aria-current', 'page')
      await expect(page.getByRole('link', { name: /flow/i })).toHaveCount(0)
      await check(page, 'rules', size)
      await page.getByRole('link', { name: 'Edit' }).click()
      await expect(page.getByLabel('Name', { exact: true })).toHaveValue(
        'Welcome',
      )
    })
  })
}
