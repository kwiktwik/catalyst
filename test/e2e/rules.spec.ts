import type { Page } from '@playwright/test'
import { chooseMore, confirmTurnOn, expect, test } from './helpers'
import { waitForStored } from './ingest'
import {
  api,
  createRule,
  type LocalReceiver,
  listRules,
  productWithWebhook,
  startLocalReceiver,
  writeKey,
} from './rules-setup'

/** The Rules screen (KWIK-1726 T1, T11) against a local webhook receiver. */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

async function openRules(page: Page, productId: string) {
  await page.getByRole('link', { name: 'Rules', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/products/${productId}/rules$`))
}

function ruleItem(page: Page, name: string) {
  return page
    .getByRole('listitem')
    .filter({ has: page.getByText(name, { exact: true }) })
}

test('T1: the empty Rules screen says what a rule is; a rule is created, edited, turned off and on, and deleted', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  await openRules(page, productId)
  await expect(
    page.getByRole('heading', { name: 'No rules yet' }),
  ).toBeVisible()
  await expect(
    page.getByText(
      'A rule sends a message on one of your channels when an event you choose arrives and its conditions hold.',
    ),
  ).toBeVisible()

  // Create.
  await page.getByRole('link', { name: 'New rule' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Welcome')
  await page.getByLabel('When this event arrives').fill('signed_up')
  await page.getByRole('button', { name: 'Add condition' }).click()
  await page.getByLabel('Condition 1 field').fill('properties.plan')
  await page.getByLabel('Condition 1 comparison').selectOption('eq')
  await page.getByLabel('Condition 1 value', { exact: true }).fill('pro')
  await expect(page.getByLabel('Send through')).toHaveValue(channelId)
  await page.getByLabel('Text').fill('Hi {{ user.id }}')
  await expect(page.getByText('A new rule is off.')).toBeVisible()
  await page.getByRole('button', { name: 'Create rule' }).click()

  // It is off, on its own page, and turned on there.
  await expect(
    page.getByRole('heading', { name: 'Edit Welcome' }),
  ).toBeVisible()
  await expect(page.getByText('This rule is off.')).toBeVisible()
  expect((await listRules(page, productId))[0]?.enabled).toBe(false)
  await page.getByRole('button', { name: 'Turn on' }).click()
  await confirmTurnOn(page)
  await expect(page.getByText('This rule is on.')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Save and apply now' }),
  ).toBeVisible()
  await page.getByRole('link', { name: 'Back to rules' }).click()

  const item = ruleItem(page, 'Welcome')
  await expect(item).toContainText(
    'When signed_up, 1 condition, send through Orders hook',
  )
  await expect(item.getByText('On', { exact: true })).toBeVisible()
  let [rule] = await listRules(page, productId)
  expect(rule).toMatchObject({
    name: 'Welcome',
    event_name: 'signed_up',
    enabled: true,
    conditions: [{ path: 'properties.plan', op: 'eq', value: 'pro' }],
    message: { text: 'Hi {{ user.id }}' },
  })

  // Edit.
  await item.getByRole('link', { name: 'Edit' }).click()
  await expect(
    page.getByRole('heading', { name: 'Edit Welcome' }),
  ).toBeVisible()
  await page.getByLabel('Name', { exact: true }).fill('Welcome pro')
  await page.getByLabel('Text').fill('Hello {{ user.id }}')
  await page.getByRole('button', { name: 'Save and apply now' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await openRules(page, productId)
  const edited = ruleItem(page, 'Welcome pro')
  await expect(edited).toBeVisible()
  ;[rule] = await listRules(page, productId)
  expect(rule).toMatchObject({
    name: 'Welcome pro',
    message: { text: 'Hello {{ user.id }}' },
  })

  // Off and on.
  await chooseMore(page, 'Welcome pro', 'Turn off')
  await expect(edited.getByText('Off', { exact: true })).toBeVisible()
  expect((await listRules(page, productId))[0]?.enabled).toBe(false)
  await chooseMore(page, 'Welcome pro', 'Turn on')
  await confirmTurnOn(page)
  await expect(edited.getByText('On', { exact: true })).toBeVisible()
  expect((await listRules(page, productId))[0]?.enabled).toBe(true)

  // Delete.
  await chooseMore(page, 'Welcome pro', 'Delete')
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Delete' })
    .click()
  await expect(
    page.getByRole('heading', { name: 'No rules yet' }),
  ).toBeVisible()
  expect(await listRules(page, productId)).toEqual([])
})

test('T1: a bad condition, an unclosed {{ and a channel removed before Save each show a sentence at the field and add no row', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  await openRules(page, productId)
  await page.getByRole('link', { name: 'New rule' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Bad one')
  await page.getByLabel('When this event arrives').fill('signed_up')

  // A condition on foo.bar.
  await page.getByRole('button', { name: 'Add condition' }).click()
  await page.getByLabel('Condition 1 field').fill('foo.bar')
  await page.getByLabel('Condition 1 value', { exact: true }).fill('x')
  await page.getByLabel('Text').fill('Hello')
  await page.getByRole('button', { name: 'Create rule' }).click()
  const conditionRow = page
    .getByRole('listitem')
    .filter({ has: page.getByLabel('Condition 1 field') })
  await expect(conditionRow.getByRole('alert')).toHaveText(
    'Condition 1: the field must start with properties. or traits., like properties.cart_value or traits.plan.',
  )
  expect(await listRules(page, productId)).toEqual([])

  // An unclosed {{.
  await conditionRow.getByRole('button', { name: 'Remove' }).click()
  await page.getByLabel('Text').fill('Hello {{ user.traits.name')
  await page.getByRole('button', { name: 'Create rule' }).click()
  await expect(
    page.locator('[id="field-message.text-error"]').getByRole('alert'),
  ).toHaveText('Text: The {{ at character 7 is never closed with }}.')
  expect(await listRules(page, productId)).toEqual([])

  // No channel: the one chosen is removed before Save.
  await page.getByLabel('Text').fill('Hello {{ user.id }}')
  const removed = await api(
    page,
    'DELETE',
    `/api/products/${productId}/channels/${channelId}`,
  )
  expect(removed.status).toBe(200)
  await page.getByRole('button', { name: 'Create rule' }).click()
  const channelField = page.getByLabel('Send through').locator('..')
  await expect(channelField.getByRole('alert')).toHaveText(
    'Choose one of the channels on the Channels screen; this one is not there.',
  )
  expect(await listRules(page, productId)).toEqual([])
})

test('T1: a rule saved with no channel chosen shows the sentence at the channel field and changes nothing', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  await createRule(page, productId, {
    name: 'Orphan',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi' },
  })
  // Its only channel is removed, so the picker has nothing chosen.
  expect(
    (
      await api(
        page,
        'DELETE',
        `/api/products/${productId}/channels/${channelId}`,
      )
    ).status,
  ).toBe(200)

  // With no channel left, the banner, the row and the editor all link to
  // Channels instead of offering an empty picker.
  await openRules(page, productId)
  const channelsPath = `/products/${productId}/channels`
  const main = page.getByRole('main')
  await expect(main.getByText('No channel is connected.')).toBeVisible()
  await expect(
    main.getByRole('link', { name: 'Connect a channel' }),
  ).toHaveAttribute('href', channelsPath)
  const orphan = ruleItem(page, 'Orphan')
  await expect(
    orphan.getByRole('link', { name: 'Open Channels' }),
  ).toHaveAttribute('href', channelsPath)
  await expect(
    orphan.getByRole('link', { name: 'Choose channel' }),
  ).toHaveCount(0)

  await orphan.getByRole('link', { name: 'Edit' }).click()
  await expect(page.getByLabel('Send through')).toHaveValue('')
  await expect(
    main.getByRole('link', { name: 'Connect one on Channels' }),
  ).toHaveAttribute('href', channelsPath)
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(
    page.getByLabel('Send through').locator('..').getByRole('alert'),
  ).toHaveText('Choose a channel.')
  const rules = await listRules(page, productId)
  expect(rules.map((rule) => [rule.name, rule.channel_id])).toEqual([
    ['Orphan', channelId],
  ])

  // Once another channel is connected, the row offers it.
  expect(
    (
      await api(page, 'POST', `/api${channelsPath}`, {
        kind: 'webhook',
        name: 'Second hook',
        config: { url: receiver.url, secret: 'whsec_e2e_0123456789abcdef' },
      })
    ).status,
  ).toBe(201)
  await page.goto(`/products/${productId}/rules`)
  await ruleItem(page, 'Orphan')
    .getByRole('link', { name: 'Choose channel' })
    .click()
  await expect(
    page.getByText('The channel this rule used was removed. Choose another.'),
  ).toBeVisible()
})

test('T11: the preview renders the latest event of that name and names a variable it lacks; with no such event it says so', async ({
  page,
}) => {
  const { productId } = await productWithWebhook(page, receiver.url)
  const key = await writeKey(page, productId)
  const track = (data: unknown) =>
    page.request.post('/v1/track', {
      headers: { authorization: `Bearer ${key}` },
      data,
    })
  expect(
    (
      await track({
        event: 'signed_up',
        user_id: 'u_asha',
        traits: { name: 'Asha' },
        properties: { plan: 'free' },
      })
    ).status(),
  ).toBe(202)
  await waitForStored(page.request, productId, 1)
  // The latest one is the one the preview uses.
  expect(
    (
      await track({
        event: 'signed_up',
        user_id: 'u_ravi',
        traits: { name: 'Ravi' },
        properties: { plan: 'pro' },
      })
    ).status(),
  ).toBe(202)
  await waitForStored(page.request, productId, 2)

  await openRules(page, productId)
  await page.getByRole('link', { name: 'New rule' }).click()
  await page.getByLabel('When this event arrives').selectOption('signed_up')
  await page
    .getByLabel('Text')
    .fill(
      'Hi {{ user.traits.name }}, plan {{ event.properties.plan }}, city {{ user.traits.city }}',
    )

  await expect(
    page.getByText('Rendered with the latest event of this name, from user'),
  ).toContainText('u_ravi')
  await expect(
    page.getByText('Hi Ravi, plan pro, city {{ user.traits.city }}', {
      exact: true,
    }),
  ).toBeVisible()
  await expect(page.getByText('No value for')).toContainText(
    '{{ user.traits.city }}',
  )

  // A name that has not arrived is typed, through "Another event…".
  await page
    .getByLabel('When this event arrives')
    .selectOption({ label: 'Another event…' })
  await expect(
    page.getByText('Type the event name your server sends.'),
  ).toBeVisible()
  await page.getByLabel('When this event arrives').fill('never_sent')
  await expect(
    page.getByText(
      'No event of this name has arrived yet. The preview appears once one does.',
    ),
  ).toBeVisible()
})
