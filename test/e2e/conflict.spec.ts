import type { Page } from '@playwright/test'
import { chooseMore, confirmTurnOn, expect, test } from './helpers'
import {
  api,
  createRule,
  type LocalReceiver,
  listRules,
  productWithWebhook,
  startLocalReceiver,
} from './rules-setup'

/**
 * KWIK-2172 6.2 and 6.3: two tabs on one rule or channel. The second save is
 * refused and offers "Load theirs" or "Keep mine", and the screens say who
 * changed what.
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
    message: { text: 'Hi' },
    enabled: false,
  })
  return {
    productId,
    rules: `/products/${productId}/rules`,
    edit: `/products/${productId}/rules/${rule.id}`,
    channels: `/products/${productId}/channels`,
    editChannel: `/products/${productId}/channels/${channelId}/edit`,
    ruleId: rule.id,
  }
}

const nameField = (page: Page) => page.getByLabel('Name', { exact: true })
const button = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true })
const refused = (page: Page) =>
  page.getByRole('alert').filter({ hasText: 'Not saved. You changed this' })

async function save(page: Page) {
  await button(page, 'Save').click()
}

test('two tabs on one rule: the second save is refused, and theirs or mine is a choice', async ({
  page,
  context,
}) => {
  const { productId, edit } = await shop(page)
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await tab.goto(edit)
    await expect(nameField(tab)).toHaveValue('Welcome')
  }
  const stored = async () => (await listRules(page, productId))[0]

  await other.getByLabel('Text').fill('Theirs')
  await save(other)
  await expect(other.getByText('Saved', { exact: true })).toBeVisible()

  // Nothing is lost on either side.
  await nameField(page).fill('Mine')
  await save(page)
  await expect(refused(page)).toBeVisible()
  await expect(nameField(page)).toHaveValue('Mine')
  expect(await stored()).toMatchObject({
    name: 'Welcome',
    message: { text: 'Theirs' },
  })

  await button(page, 'Load theirs').click()
  await expect(page.getByLabel('Text')).toHaveValue('Theirs')
  await expect(nameField(page)).toHaveValue('Welcome')
  await expect(refused(page)).toHaveCount(0)

  // Loaded, so the next save is made from theirs.
  await page.getByLabel('Text').fill('After theirs')
  await save(page)
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  expect((await stored())?.message).toEqual({ text: 'After theirs' })

  // The other tab is behind now. It keeps its own, with what it typed after the refusal.
  await other.getByLabel('Text').fill('Mine')
  await save(other)
  await expect(refused(other)).toBeVisible()
  await other.getByLabel('Text').fill('Mine, and more')
  await button(other, 'Keep mine').click()
  await expect(refused(other)).toHaveCount(0)
  await expect
    .poll(async () => (await stored())?.message)
    .toEqual({ text: 'Mine, and more' })
})

test('turning a rule on in its own editor does not get in the way of the next save', async ({
  page,
}) => {
  const { productId, edit } = await shop(page)
  await page.goto(edit)
  await button(page, 'Turn on').click()
  await confirmTurnOn(page)
  await expect(page.getByText('This rule is on.')).toBeVisible()
  await nameField(page).fill('Hello')
  await button(page, 'Save and apply now').click()
  await expect(page.getByRole('heading', { name: 'Edit Hello' })).toBeVisible()
  await expect(refused(page)).toHaveCount(0)
  // Off with something half typed: that stays, and can be saved.
  await nameField(page).fill('Hello again')
  await button(page, 'Turn off').click()
  await expect(page.getByText('This rule is off.')).toBeVisible()
  await expect(nameField(page)).toHaveValue('Hello again')
  await save(page)
  await expect
    .poll(async () => (await listRules(page, productId))[0])
    .toMatchObject({ name: 'Hello again', enabled: false })
})

test('a rule can be turned on right after it is saved, before the list is read again', async ({
  page,
}) => {
  const { productId, edit } = await shop(page)
  await page.goto(edit)
  await nameField(page).fill('Hello')
  // The list as it was read before the save is all the screen has for now.
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(`**/api/products/${productId}/rules`, async (route) => {
    await held
    await route.continue()
  })
  await save(page)
  await button(page, 'Turn on').click()
  await confirmTurnOn(page)
  await expect(page.getByText('Hello is on')).toBeVisible()
  release()
  await expect(page.getByText('This rule is on.')).toBeVisible()
})

test('the list asks before it switches or deletes a rule that was changed since', async ({
  page,
}) => {
  const { productId, rules, ruleId } = await shop(page)
  const path = `/api/products/${productId}/rules/${ruleId}`
  const question = page.getByRole('alertdialog')
  await page.goto(rules)
  await expect(page.getByText(/^Last changed by you, /)).toBeVisible()

  await api(page, 'PATCH', path, { name: 'Renamed' })
  await chooseMore(page, 'Welcome', 'Delete')
  await button(page, 'Delete').click()
  await expect(question).toContainText('"Welcome" was changed')
  await question.getByRole('button', { name: 'Load theirs' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible()
  expect(await listRules(page, productId)).toHaveLength(1)

  await api(page, 'PATCH', path, { name: 'Renamed again' })
  await chooseMore(page, 'Renamed', 'Delete')
  await button(page, 'Delete').click()
  await question.getByRole('button', { name: 'Delete anyway' }).click()
  await expect(page.getByText('No rules yet')).toBeVisible()
  expect(await listRules(page, productId)).toHaveLength(0)
})

test('two tabs on one channel, and Agents lists every change', async ({
  page,
  context,
}) => {
  const { productId, editChannel, channels } = await shop(page)
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await tab.goto(editChannel)
    await expect(nameField(tab)).toHaveValue('Orders hook')
  }
  await nameField(other).fill('Theirs')
  await save(other)
  await expect(other).toHaveURL(channels)

  await nameField(page).fill('Mine')
  await save(page)
  await expect(refused(page)).toBeVisible()
  await button(page, 'Load theirs').click()
  await expect(nameField(page)).toHaveValue('Theirs')
  await other.goto(editChannel)
  await nameField(other).fill('Theirs again')
  await save(other)
  await expect(other).toHaveURL(channels)
  await nameField(page).fill('Mine')
  await save(page)
  await button(page, 'Keep mine').click()
  await expect(page).toHaveURL(channels)
  await expect(page.getByRole('heading', { name: 'Mine' })).toBeVisible()

  await page.goto(`/products/${productId}/agents`)
  const rows = page
    .getByRole('table', { name: 'Recent changes' })
    .locator('tbody tr')
  await expect(rows.first()).toContainText('Edited channel "Mine": name')
  await expect(rows.first()).toContainText('You')
  await expect(rows.last()).toContainText('Created the product "Demo shop"')
  await expect(rows).toHaveCount(6)
})
