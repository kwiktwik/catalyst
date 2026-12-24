import type { Page } from '@playwright/test'
import { confirmTurnOn, expect, fillLogin, newEmail, test } from './helpers'
import { sendEvents } from './ingest'
import { type LocalReceiver, startLocalReceiver } from './rules-setup'

/** KWIK-2170: from the first login to a message received, with nothing but the buttons Home shows. */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

/** The one open step of Home: its place in the list, and what is in it. */
function openStep(page: Page) {
  return page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ has: page.getByRole('button', { expanded: true }) })
}

async function expectStep(page: Page, done: number, title: string) {
  await expect(page.getByText(`${done} of 5 done`)).toBeVisible({
    timeout: 10_000,
  })
  await expect(openStep(page)).toHaveCount(1)
  await expect(openStep(page)).toContainText(title)
}

test("first login to a received message, using only Home's buttons", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.goto('/login')
  await fillLogin(page, newEmail())
  await page.getByLabel('Product name').fill('Demo shop')
  await page.getByRole('button', { name: 'Create product' }).click()
  await expectStep(page, 0, 'Connect your app')

  // Step 1, without code: a sample arrives and the step stays open.
  await page.getByRole('button', { name: 'Send a sample event' }).click()
  await expect(page.getByText('Sample signed_up received.')).toBeVisible()
  await expect(page.getByText('Only a sample event so far')).toBeVisible()
  await expectStep(page, 0, 'Connect your app')

  // Then the way an app does it, with the key from the prompt.
  await page.getByRole('button', { name: 'Create key & copy prompt' }).click()
  const prompt = page.locator('pre', { hasText: 'Write key: ck_' })
  await expect(prompt).toBeVisible()
  const key = /Write key: (ck_[A-Za-z0-9_-]{43})/.exec(
    (await prompt.textContent()) ?? '',
  )?.[1]
  if (!key) throw new Error('The prompt holds no write key')
  await sendEvents(page.request, key, [
    {
      event: 'signed_up',
      user_id: 'u_1',
      event_id: 'signed_up:u_1',
      traits: { first_name: 'Asha' },
    },
  ])
  await expectStep(page, 1, 'Connect a channel')

  // Step 2: choose, what you need, fill in and check. It leads back to Home.
  await page.getByRole('link', { name: 'Connect a channel' }).click()
  await page.getByRole('link', { name: /^Webhook/ }).click()
  await expect(
    page.getByRole('heading', { name: 'What you need and where to find it' }),
  ).toBeVisible()
  await page.getByLabel('Name', { exact: true }).fill('Orders hook')
  await page.getByLabel('URL').fill(receiver.url)
  await page.getByLabel('Signing secret').fill('whsec_e2e_0123456789abcdef')
  await page.getByRole('button', { name: 'Connect' }).click()
  await expectStep(page, 2, 'Write your first message')

  // Step 3: the event is filled in.
  await page.getByRole('link', { name: 'Create rule' }).click()
  await expect(page.getByLabel('When this event arrives')).toHaveValue(
    'signed_up',
  )
  await page.getByLabel('Name', { exact: true }).fill('Welcome')
  await page.getByLabel('Text').fill('Hi {{ user.traits.first_name }}')
  await page.getByRole('button', { name: 'Create rule' }).click()
  await expectStep(page, 3, 'Test it')

  // Step 4 sends nothing.
  receiver.arrived.length = 0
  await page.getByRole('link', { name: 'Test', exact: true }).click()
  await page.getByRole('button', { name: 'Test', exact: true }).click()
  await expect(page.getByText('Nothing stops this message')).toBeVisible()
  await expect(page.getByText('Hi Asha')).toBeVisible()
  await page.getByRole('link', { name: 'Back to Home' }).click()
  await expectStep(page, 4, 'Turn it on')
  expect(receiver.arrived).toHaveLength(0)

  // Step 5 first says how often it would have sent.
  await page.getByRole('button', { name: 'Turn on' }).click()
  await expect(page.getByRole('alertdialog')).toContainText(
    'signed_up arrived 1 time in the last 7 days. The latest one would match',
  )
  await confirmTurnOn(page)
  await expect(page.getByText('5 of 5 done')).toBeVisible()
  await expect(
    page.getByText('The first real message shows here.'),
  ).toBeVisible()

  await sendEvents(page.request, key, [
    { event: 'signed_up', user_id: 'u_2', traits: { first_name: 'Ravi' } },
  ])
  await expect.poll(() => receiver.arrived.length, { timeout: 30_000 }).toBe(1)
  expect(JSON.parse(receiver.arrived[0]?.body ?? '{}')).toMatchObject({
    text: 'Hi Ravi',
    user: { id: 'u_2' },
  })

  // Home is the daily view from here on.
  await expect(
    page.getByRole('heading', { name: 'Needs attention' }),
  ).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText(/of 5 done/)).toHaveCount(0)
  await expect(
    page.getByRole('table', { name: 'Latest messages' }),
  ).toContainText('u_2')
})
