import { createProduct, expect, logIn, test } from './helpers'
import { api, type LocalReceiver, startLocalReceiver } from './rules-setup'
import { check, sizes } from './screen-check'

/** The pace of a channel on its form (docs/CHANNELS.md, "Pace"), on the port 5177 dev server, which has it switched on. */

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

    test('a link fills in a pace, a person saves it and takes it away', async ({
      page,
    }) => {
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
      const edit = `/products/${productId}/channels/${connected.body.channel.id}/edit`

      await page.goto(`${edit}?pace.per_minute=60`)
      const minute = page.getByLabel(/^Most messages in a minute/)
      const day = page.getByLabel(/^Most messages in 24 hours/)
      await expect(minute).toHaveValue('60')
      await expect(page.getByRole('status')).toContainText(
        'Most messages in a minute, now empty',
      )
      await day.fill('many')
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.getByRole('alert')).toContainText(
        'Enter the messages in 24 hours as a whole number',
      )
      await check(page, 'channel pace', size)
      await day.fill('1000')
      await page.getByRole('button', { name: 'Save' }).click()
      const pace = page.getByText('At most 60 a minute and 1000 in 24 hours')
      await expect(pace).toBeVisible()
      await check(page, 'channels with a pace', size)

      await page.goto(edit)
      await expect(minute).toHaveValue('60')
      await minute.fill('')
      await day.fill('')
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(
        page.getByRole('button', { name: 'Send test' }),
      ).toBeVisible()
      await expect(pace).toHaveCount(0)
    })
  })
}
