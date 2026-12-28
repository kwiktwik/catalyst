import type { Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import {
  api,
  type LocalReceiver,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/** Transactional messages on the screens (docs/UNSUBSCRIBE.md, "Kind of message"), on the port 5177 dev server, which has them switched on. */

test.use({ actionTimeout: 10_000 })

let resend: LocalReceiver

test.beforeEach(async () => {
  resend = await startLocalReceiver()
})

test.afterEach(async () => {
  await resend.close()
})

const sentence =
  '1 message is transactional. An unsubscribe from marketing will not stop it.'

async function shop(page: Page) {
  await logIn(page)
  const productId = await createProduct(page, 'Demo shop')
  const port = /r-(\d+)\./.exec(resend.url)?.[1]
  const connected = await api<{ channel: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/channels`,
    {
      kind: 'email_resend',
      name: 'Email',
      config: { api_key: `re_e2e_${port}`, from: 'hello@mail.example.com' },
    },
  )
  expect(connected.status).toBe(201)
  const created = await api<{ rule: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/rules`,
    {
      name: 'Order paid',
      event_name: 'order_paid',
      channel_id: connected.body.channel.id,
      message: { subject: 'Thank you', html: '<p>Paid</p>' },
      enabled: false,
    },
  )
  expect(created.status).toBe(201)
  return {
    productId,
    channelId: connected.body.channel.id,
    ruleId: created.body.rule.id,
  }
}

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } })

    test('a rule is marked, asks before it goes on, and reaches who wants no marketing', async ({
      page,
    }) => {
      const { productId, ruleId } = await shop(page)
      const base = `/products/${productId}`
      await page.goto(`${base}/rules/${ruleId}`)
      const marketing = page.getByRole('radio', { name: 'Marketing' })
      await expect(marketing).toBeChecked()
      await page.getByRole('radio', { name: 'Transactional' }).check()
      await check(page, 'rule transactional', size)
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.getByText('Saved', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText(sentence)
      await dialog.getByRole('button', { name: 'Turn on' }).click()
      await expect(dialog).toHaveCount(0)

      const key = await writeKey(page, productId)
      const track = (event_id: string) =>
        page.request.post('/v1/track', {
          headers: { authorization: `Bearer ${key}` },
          data: {
            event: 'order_paid',
            event_id,
            user_id: 'u_1',
            traits: { email: 'asha@example.com' },
          },
        })
      resend.arrived.length = 0
      await track('paid:1')
      await expect
        .poll(() => resend.arrived.length, { timeout: 30_000 })
        .toBe(1)
      expect(resend.arrived[0]?.body).not.toMatch(/unsubscribe/i)

      await page.goto(`${base}/people/u_1`)
      const gets = page.getByLabel('What they get on email')
      await expect(gets).toHaveValue('all')
      await gets.selectOption({ label: 'Nothing' })
      await expect(gets).toBeEnabled()
      await expect(gets).toHaveValue('everything')
      await gets.selectOption({ label: 'No marketing' })
      await expect(gets).toBeEnabled()
      await expect(gets).toHaveValue('marketing')
      await expect(page.getByText(/^Unsubscribed from marketing/)).toBeVisible()
      await check(page, 'person no marketing', size)

      await page.goto(`${base}/rules/${ruleId}/test`)
      await page.getByRole('button', { name: 'Test', exact: true }).click()
      await expect(
        page.getByText(
          'Unsubscribed from marketing on email, would still send',
        ),
      ).toBeVisible()

      await page.goto(`${base}/messages`)
      await page.getByLabel('Kind').selectOption({ label: 'Marketing' })
      await expect(page).toHaveURL(/transactional=false/)
      await expect(page.locator('tbody tr')).toHaveCount(0)
      await page.getByLabel('Kind').selectOption({ label: 'Transactional' })
      await expect(page.locator('tbody tr')).toHaveCount(1)
      await expect(page.locator('tbody tr')).toContainText('Transactional')
      await check(page, 'messages transactional', size)
    })

    test('a message of a flow is marked, and the publish names how many', async ({
      page,
    }) => {
      const { productId, channelId } = await shop(page)
      const made = await api<{ flow: { id: string } }>(
        page,
        'POST',
        `/api/products/${productId}/flows`,
        {
          name: 'Order',
          draft: {
            trigger: { event: 'order_paid' },
            steps: [
              {
                id: 'm1',
                type: 'message',
                channel_id: channelId,
                message: { subject: 'Thank you', html: '<p>Paid</p>' },
              },
            ],
          },
        },
      )
      expect(made.status).toBe(201)
      await page.goto(`/products/${productId}/flows/${made.body.flow.id}`)
      await page.getByRole('button', { name: /^Message · Email/ }).click()
      await page.getByRole('radio', { name: 'Transactional' }).check()
      await check(page, 'flow transactional', size)
      if (size === 'phone') {
        await page.getByRole('button', { name: 'Close' }).click()
      }
      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText(sentence)
      await dialog.getByRole('button', { name: 'Turn on' }).click()
      await expect(dialog).toHaveCount(0)
      await page.goto(`/products/${productId}/agents`)
      await expect(page.getByText(/with 1 transactional message/)).toBeVisible()
    })
  })
}
