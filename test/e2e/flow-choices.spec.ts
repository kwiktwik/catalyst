import { createProduct, expect, logIn, test } from './helpers'
import { waitForStored } from './ingest'
import {
  api,
  type LocalReceiver,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * A condition about a message and about reaching a person, and one run per
 * order (docs/FLOWS.md), on the port 5177 dev server, which has both on.
 */

test.use({ actionTimeout: 10_000 })

let resend: LocalReceiver

test.beforeEach(async () => {
  resend = await startLocalReceiver()
})

test.afterEach(async () => {
  await resend.close()
})

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } })

    test('a person sets both, sees the warning, and Test says what it assumed', async ({
      page,
    }) => {
      await logIn(page)
      const productId = await createProduct(page, 'Demo shop')
      const port = /r-(\d+)\./.exec(resend.url)?.[1]
      const channel = await api<{ channel: { id: string } }>(
        page,
        'POST',
        `/api/products/${productId}/channels`,
        {
          kind: 'email_resend',
          name: 'Email',
          config: { api_key: `re_e2e_${port}`, from: 'hello@mail.example.com' },
        },
      )
      expect(channel.status).toBe(201)
      const message = (id: string) => ({
        id,
        type: 'message',
        channel_id: channel.body.channel.id,
        message: { subject: id, html: '<p>Hi</p>' },
      })
      const made = await api<{ flow: { id: string } }>(
        page,
        'POST',
        `/api/products/${productId}/flows`,
        {
          name: 'Payment',
          draft: {
            trigger: { event: 'order_placed' },
            exit_events: ['order_paid'],
            steps: [
              message('first'),
              { id: 'c', type: 'condition', yes: [message('second')], no: [] },
            ],
          },
        },
      )
      expect(made.status).toBe(201)
      const key = await writeKey(page, productId)
      for (const [event, properties] of [
        ['order_placed', { order_id: 'A' }],
        ['order_paid', {}],
      ] as const) {
        const sent = await page.request.post('/v1/track', {
          headers: { authorization: `Bearer ${key}` },
          data: { event, user_id: 'u_1', properties },
        })
        expect(sent.status()).toBe(202)
      }
      // The check looks at stored events, and runs again only when the draft changes.
      await waitForStored(page.request, productId, 2)
      const close = async () => {
        if (size === 'phone') {
          await page.getByRole('button', { name: 'Close' }).click()
        }
      }

      await page.goto(`/products/${productId}/flows/${made.body.flow.id}`)
      await page.getByRole('button', { name: /^When order_placed/ }).click()
      await page.getByLabel(/^One run per/).fill('properties.order_id')
      await expect(
        page.getByText('It counts for each order_id by itself'),
      ).toBeVisible()
      await check(page, 'flow key', size)
      await close()
      await expect(
        page.getByText(/order_paid event has no usable properties.order_id/),
      ).toBeVisible()

      await page.getByRole('button', { name: /^If/ }).click()
      await page
        .getByRole('button', { name: 'A message in this flow…' })
        .click()
      await expect(page.getByLabel('Condition 1: this message')).toHaveValue(
        'first',
      )
      await expect(
        page.getByLabel('Condition 1: what became of it'),
      ).toHaveValue('not_sent')
      await page.getByRole('button', { name: 'Can be reached on…' }).click()
      await page
        .getByLabel('Condition 2: can be reached on')
        .selectOption('email')
      await check(page, 'flow conditions', size)
      await close()
      await expect(
        page.getByRole('button', {
          name: /^If the message in step 1 was not sent and can be reached on email with a marketing message/,
        }),
      ).toBeVisible()
      await expect(page.getByText(/Catalyst may not know yet/)).toBeVisible()

      await page.getByRole('button', { name: 'Test', exact: true }).click()
      await page.getByRole('button', { name: 'Show the path' }).click()
      await expect(
        page.getByText(
          'Test counts the message in step 1 as not sent, because it would be skipped.',
        ),
      ).toBeVisible()
    })
  })
}
