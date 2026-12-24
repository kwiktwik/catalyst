import type { Page } from '@playwright/test'
import { confirmTurnOn, expect, test } from './helpers'
import { eventRows, sendEvents, waitForStored } from './ingest'
import {
  api,
  createRule,
  d1,
  type LocalReceiver,
  listRules,
  newRule,
  productWithWebhook,
  q,
  startLocalReceiver,
  writeKey,
} from './rules-setup'

/**
 * KWIK-2168: a rule has its own page that survives a reload, an editor with
 * unsaved changes asks before it is left, a new rule is off, and Events and
 * Messages update by themselves.
 */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

async function shop(page: Page) {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  const rule = await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi {{ user.id }}' },
  })
  const rules = `/products/${productId}/rules`
  return {
    productId,
    channelId,
    rules,
    /** Where `rules` leads. */
    list: `/products/${productId}/flows`,
    edit: `${rules}/${rule.id}`,
  }
}

const nameField = (page: Page) => page.getByLabel('Name', { exact: true })

for (const { size, viewport } of [
  { size: 'laptop', viewport: { width: 1280, height: 800 } },
  { size: 'phone', viewport: { width: 390, height: 844 } },
]) {
  test.describe(size, () => {
    test.use({ viewport })

    test('the pages of a new and an existing rule stay after a reload', async ({
      page,
    }) => {
      const { rules, edit } = await shop(page)
      await page.goto(rules)
      await newRule(page)
      await expect(page).toHaveURL(`${rules}/new`)
      await page.reload()
      await expect(
        page.getByRole('heading', { name: 'New rule' }),
      ).toBeVisible()
      await page.getByRole('link', { name: 'Cancel' }).click()

      await page.getByRole('link', { name: 'Edit' }).click()
      await expect(page).toHaveURL(edit)
      await page.reload()
      await expect(page).toHaveURL(edit)
      await expect(nameField(page)).toHaveValue('Welcome')
      await expect(page.getByLabel('Text')).toHaveValue('Hi {{ user.id }}')
    })

    test('unsaved changes ask before a link, Back, Log out and closing the tab; saved or undone ones do not', async ({
      page,
    }) => {
      const { productId, rules, list, edit } = await shop(page)
      const question = page.getByRole('alertdialog')
      const answer = (name: string) =>
        question.getByRole('button', { name }).click()
      await page.goto(rules)
      await page.getByRole('link', { name: 'Edit' }).click()

      // A change that is undone is not a change.
      await page.getByLabel('Text').fill('Changed')
      await page.getByLabel('Text').fill('Hi {{ user.id }}')
      await page.getByRole('link', { name: 'Back to Flows' }).click()
      await expect(page).toHaveURL(list)
      await page.getByRole('link', { name: 'Edit' }).click()

      const kept = async () => {
        await expect(question).toHaveCount(0)
        await expect(page).toHaveURL(edit)
        await expect(nameField(page)).toHaveValue('Half written')
      }
      await nameField(page).fill('Half written')
      await page.getByRole('link', { name: 'Messages', exact: true }).click()
      await expect(question).toContainText('Leave without saving?')
      await answer('Keep editing')
      await kept()

      await page.goBack()
      await expect(question).toBeVisible()
      // It stays open once the router has put the address back.
      await expect(page).toHaveURL(edit)
      await page.waitForTimeout(300)
      await expect(question).toBeVisible()
      await page.keyboard.press('Escape')
      await kept()

      await page.getByRole('button', { name: 'Log out' }).click()
      await answer('Keep editing')
      await kept()

      // The browser asks this one, in its own words.
      const asked = page.waitForEvent('dialog')
      const reload = page.reload({ timeout: 3_000 }).catch(() => null)
      const dialog = await asked
      expect(dialog.type()).toBe('beforeunload')
      await dialog.dismiss()
      await reload
      await kept()

      await page.goBack()
      await answer('Leave')
      await expect(page).toHaveURL(list)
      expect((await listRules(page, productId))[0]?.name).toBe('Welcome')

      // Saved changes are safe, so nothing asks.
      await page.getByRole('link', { name: 'Edit' }).click()
      await nameField(page).fill('Hello')
      await page.getByRole('button', { name: 'Save and apply now' }).click()
      await expect(
        page.getByRole('heading', { name: 'Edit Hello' }),
      ).toBeVisible()
      await page.goBack()
      await expect(page).toHaveURL(list)
      await expect(page.getByRole('heading', { name: 'Hello' })).toBeVisible()

      // Logging out for good drops them.
      await page.getByRole('link', { name: 'Edit' }).click()
      await nameField(page).fill('Dropped')
      await page.getByRole('button', { name: 'Log out' }).click()
      await answer('Leave')
      await expect(page).toHaveURL('/login')
      await expect(question).toHaveCount(0)
    })

    test('a new rule is off and sends nothing until it is turned on', async ({
      page,
    }) => {
      const { productId, rules } = await shop(page)
      await page.goto(rules)
      await newRule(page)
      await nameField(page).fill('Paid')
      await page.getByLabel('When this event arrives').fill('order_paid')
      await page.getByLabel('Text').fill('Thanks')
      await page.getByRole('button', { name: 'Create rule' }).click()
      await expect(
        page.getByRole('heading', { name: 'Edit Paid' }),
      ).toBeVisible()
      await expect(page.getByText('This rule is off.')).toBeInViewport()

      const key = await writeKey(page, productId)
      const track = (user_id: string) =>
        sendEvents(page.request, key, [{ event: 'order_paid', user_id }])
      const sentTo = async () =>
        (
          await api<{ deliveries: Array<{ user_id: string }> }>(
            page,
            'GET',
            `/api/products/${productId}/deliveries`,
          )
        ).body.deliveries.map((delivery) => delivery.user_id)
      await track('u_before')
      await waitForStored(page.request, productId, 1)

      // An unsaved change has to be saved before the rule is turned on.
      const turnOn = page.getByRole('button', { name: 'Turn on' })
      await page.getByLabel('Text').fill('Thank you')
      await expect(turnOn).toBeDisabled()
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await turnOn.click()
      await confirmTurnOn(page)
      await expect(page.getByText('This rule is on.')).toBeVisible()
      await track('u_after')
      await expect.poll(sentTo, { timeout: 30_000 }).toEqual(['u_after'])

      // Back skips the empty form of the new rule.
      await page.goBack()
      await expect(page).toHaveURL(`/products/${productId}/flows/new`)
    })

    test('events and messages arrive without a click, and an open row stays open', async ({
      page,
    }) => {
      const { productId } = await shop(page)
      const key = await writeKey(page, productId)
      const signUp = (user_id: string) =>
        sendEvents(page.request, key, [{ event: 'signed_up', user_id }])
      const drawer = page.getByRole('dialog')
      const rows = eventRows(page)

      await page.goto(`/products/${productId}/events`)
      await expect(
        page.getByRole('heading', { name: 'No events yet' }),
      ).toBeVisible()
      await signUp('u_1')
      await expect(rows).toHaveCount(1, { timeout: 15_000 })
      await rows.first().getByRole('button').click()
      await signUp('u_2')
      await expect(rows).toHaveCount(2, { timeout: 15_000 })
      await expect(drawer).toContainText('u_1')

      // On Messages the open one leaves the filter, and stays open and true.
      await expect
        .poll(
          () =>
            d1(
              `SELECT count(*) AS n FROM deliveries WHERE product_id = ${q(productId)} AND status = 'sent'`,
            )[0]?.n,
          { timeout: 30_000 },
        )
        .toBe(2)
      const set = (to: string) =>
        d1(
          `UPDATE deliveries SET status = ${q(to)}, due_at = 4102444800000 WHERE product_id = ${q(productId)} AND user_id = 'u_1'`,
        )
      set('scheduled')
      await page.goto(`/products/${productId}/messages?status=scheduled`)
      await expect(rows).toHaveCount(1)
      await rows.first().getByRole('button').click()
      await expect(drawer).toContainText('Retrying at')
      set('sent')
      await expect(rows).toHaveCount(0, { timeout: 15_000 })
      await expect(drawer).toContainText(
        'Accepted by the provider, no delivery report',
      )
    })
  })
}

test('the list is not asked for while the tab is hidden', async ({ page }) => {
  const { productId } = await shop(page)
  await page.goto(`/products/${productId}/events`)
  await expect(
    page.getByRole('heading', { name: 'No events yet' }),
  ).toBeVisible()
  let asked = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/events')) asked += 1
  })
  const show = (state: 'hidden' | 'visible') =>
    page.evaluate((next) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => next,
      })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    }, state)
  await show('hidden')
  await page.waitForTimeout(500)
  asked = 0
  await page.waitForTimeout(6_000)
  expect(asked).toBe(0)
  await show('visible')
  await expect.poll(() => asked, { timeout: 10_000 }).toBeGreaterThan(0)
})

test('a channel form with unsaved changes asks too, and saving it does not', async ({
  page,
}) => {
  const { productId, channelId } = await shop(page)
  await page.goto(`/products/${productId}/channels/${channelId}/edit`)
  await nameField(page).fill('Renamed hook')
  await page.getByRole('button', { name: 'Cancel' }).click()
  const question = page.getByRole('alertdialog')
  await question.getByRole('button', { name: 'Keep editing' }).click()
  await expect(nameField(page)).toHaveValue('Renamed hook')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page).toHaveURL(`/products/${productId}/channels`)
  await expect(question).toHaveCount(0)
  await expect(
    page.getByRole('heading', { name: /^Renamed hook/ }),
  ).toBeVisible()
})
