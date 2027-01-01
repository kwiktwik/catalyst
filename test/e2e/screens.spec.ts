import type { Page } from '@playwright/test'
import { accountId, phoneNumberId } from '../fixtures/whatsapp-templates'
import { createProduct, expect, logIn, test } from './helpers'
import { sendEvents, waitForStored } from './ingest'
import { agentKey, toolJson } from './mcp'
import {
  api,
  createRule,
  type LocalReceiver,
  listRules,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * KWIK-2167: every screen at a laptop's and a phone's width. On each one an
 * accessibility check finds nothing serious, the page does not scroll
 * sideways, and every link, button and input is inside the screen.
 */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

/** Names and ids as long as a customer may make them. */
const longName = `Reminder for ${'a_very_long_name_without_a_break_'.repeat(2)}`
const longUser = `user_${'0123456789abcdef'.repeat(4)}`

async function connect(page: Page, productId: string, body: unknown) {
  const made = await api<{ channel: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/channels`,
    body,
  )
  expect(made.status).toBe(201)
  return made.body.channel.id
}

/** A product with channels, rules, events and messages. */
async function fullProduct(page: Page) {
  const productId = await createProduct(page, `Shop ${longName}`)
  const hook = await connect(page, productId, {
    kind: 'webhook',
    name: 'Orders hook',
    config: { url: receiver.url, secret: 'whsec_e2e_0123456789abcdef' },
  })
  const whatsApp = await connect(page, productId, {
    kind: 'whatsapp_cloud',
    name: 'Shop WhatsApp',
    config: {
      phone_number_id: phoneNumberId,
      access_token: 'EAAGtest',
      business_account_id: accountId,
    },
  })
  await createRule(page, productId, {
    name: longName,
    event_name: 'signed_up',
    channel_id: hook,
    message: { text: 'Hi {{ user.traits.first_name }}' },
  })
  await createRule(page, productId, {
    name: 'Cart reminder',
    event_name: 'cart_abandoned',
    channel_id: hook,
    wait_seconds: 3600,
    unless_event: 'order_paid',
    message: { text: 'Your cart' },
  })
  const key = await writeKey(page, productId)
  await sendEvents(page.request, key, [
    {
      event: 'signed_up',
      user_id: longUser,
      event_id: `signed_up:${longUser}`,
      traits: { email: `${longUser}@example.com` },
      properties: { note: 'x'.repeat(200) },
    },
    { event: 'cart_abandoned', user_id: 'u_2' },
  ])
  await waitForStored(page.request, productId, 2)
  await expect
    .poll(
      async () => {
        const listed = await api<{ deliveries: Array<{ status: string }> }>(
          page,
          'GET',
          `/api/products/${productId}/deliveries`,
        )
        return listed.body.deliveries.map((d) => d.status).sort()
      },
      { timeout: 30_000 },
    )
    .toEqual(['scheduled', 'skipped'])
  return { productId, whatsApp }
}

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height }, actionTimeout: 10_000 })
    test.setTimeout(90_000)

    test('screens with nothing in them yet', async ({ page }) => {
      await page.goto('/login')
      await expect(page.getByLabel('Email')).toBeVisible()
      await check(page, 'login', size)

      await logIn(page)
      await expect(
        page.getByRole('heading', { name: 'What is your product called?' }),
      ).toBeVisible()
      await check(page, 'products empty', size)

      const productId = await createProduct(page, 'Shop')
      for (const [path, heading] of [
        ['home', 'With your coding agent'],
        ['flows', 'No flows yet'],
        ['flows/new', 'New flow'],
        ['flows/none', 'No such flow'],
        ['rules/new', 'Connect a channel first'],
        ['rules/none', 'No such rule'],
        ['rules/none/test', 'No such rule'],
        ['messages', 'No messages yet'],
        ['people', 'No people yet'],
        ['events', 'No events yet'],
        ['channels', 'No channels yet'],
        ['agents', 'Connect an agent'],
        ['settings/keys', 'No write keys yet'],
        ['people/nobody', 'No such user yet'],
      ] as const) {
        await page.goto(`/products/${productId}/${path}`)
        await expect(page.getByRole('heading', { name: heading })).toBeVisible()
        await check(page, `${path.replaceAll('/', ' ')} empty`, size)
      }
    })

    test('a product moves to another account', async ({ page }) => {
      const name = `Shop ${longName}`
      const to = await logIn(page)
      const logOut = () => page.getByRole('button', { name: 'Log out' }).click()
      await logOut()
      const from = await logIn(page)
      const productId = await createProduct(page, name)
      const settings = `/products/${productId}/settings`
      const form = page.getByRole('form', { name: 'Move to another account' })
      const offer = page.getByText(`${from} wants to give you ${name}`)
      const startIt = async () => {
        await form.getByLabel('Email of the other account').fill(to)
        await form.getByLabel(/^Type/).fill(name)
        await form.getByRole('button', { name: 'Move product' }).click()
        await expect(page.getByText(`Waiting for ${to}`)).toBeVisible()
      }

      await page.goto(settings)
      await form.getByLabel('Email of the other account').fill('no@example.com')
      await form.getByLabel(/^Type/).fill(name)
      await form.getByRole('button', { name: 'Move product' }).click()
      await expect(page.getByText('No account here has this')).toBeVisible()
      await check(page, 'settings move refused', size)
      await startIt()
      await check(page, 'settings move waiting', size)
      await page.getByRole('button', { name: 'Cancel the move' }).click()
      await startIt()
      await logOut()

      // The other account has no product yet, and sees the offer all the same.
      await logIn(page, to)
      await expect(offer).toBeVisible()
      await check(page, 'products offered', size)
      await page.getByRole('button', { name: /^Accept/ }).click()
      await expect(page.getByRole('link', { name: /^Shop/ })).toBeVisible()
      await expect(offer).toHaveCount(0)
      await page.goto(`/products/${productId}/agents`)
      await expect(
        page.getByText(`from ${from} to ${to}`).first(),
      ).toBeVisible()
      await check(page, 'agents after a move', size)
      await logOut()

      await logIn(page, from)
      await page.goto(settings)
      await expect(
        page.getByText('There is no product with this id.'),
      ).toBeVisible()
    })

    test('screens with something in them', async ({ page }) => {
      await logIn(page)
      const { productId, whatsApp } = await fullProduct(page)
      const open = async (path: string) => {
        await page.goto(`/products/${productId}/${path}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      }
      const close = () => page.getByRole('button', { name: 'Close' }).click()
      const more = (of: string) =>
        page.getByRole('button', { name: `More for ${of}` }).click()

      await page.goto('/products')
      await expect(page.getByRole('link', { name: /^Shop/ })).toBeVisible()
      await check(page, 'products', size)

      await open('home')
      await page.getByRole('button', { name: /^Connect your app/ }).click()
      await page
        .getByRole('button', { name: 'Create key & copy prompt' })
        .click()
      await expect(page.getByText('It is shown only once')).toBeVisible()
      await check(page, 'home', size)
      await page.getByRole('button', { name: /switch product$/ }).click()
      await expect(
        page.getByRole('menuitem', { name: 'All products' }),
      ).toBeVisible()
      await check(page, 'product switcher', size)

      await open('flows')
      await expect(page.getByText('Waiting for')).toHaveCount(0)
      await check(page, 'rules', size)
      await more('Cart reminder')
      await check(page, 'rules menu', size)
      await page.getByRole('menuitem', { name: 'Delete' }).click()
      await expect(page.getByRole('alertdialog')).toBeVisible()
      await check(page, 'rules delete', size)
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.getByRole('link', { name: 'Edit' }).first().click()
      await page.getByRole('button', { name: 'Add condition' }).click()
      await expect(page.getByText('Rendered with the latest')).toBeVisible()
      await check(page, 'rules editor', size)
      const [rule] = await listRules(page, productId)
      await api(page, 'PATCH', `/api/products/${productId}/rules/${rule?.id}`, {
        wait_seconds: 120,
      })
      await page.getByRole('button', { name: 'Remove', exact: true }).click()
      await page.getByLabel('Name', { exact: true }).fill('Mine')
      await page.getByRole('button', { name: /^Save/ }).click()
      await expect(
        page.getByRole('button', { name: 'Load theirs' }),
      ).toBeVisible()
      await check(page, 'rules editor changed since', size)
      await page.getByRole('link', { name: 'Back to Flows' }).click()
      await expect(page.getByRole('alertdialog')).toBeVisible()
      await check(page, 'rules editor leave', size)
      await page.getByRole('button', { name: 'Leave' }).click()
      await open('rules/new')
      await check(page, 'rules new', size)

      await open('messages')
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await check(page, 'messages', size)
      await page.getByRole('button', { name: longUser }).click()
      await expect(
        page.getByRole('list', { name: 'What happened' }),
      ).toBeVisible()
      await check(page, 'messages drawer', size)
      await page.getByRole('button', { name: 'Copy for agent' }).click()
      await expect(page.getByText('Create key and copy')).toBeVisible()
      await check(page, 'messages drawer agent', size)
      await open('messages?status=failed')
      await expect(
        page.getByRole('button', { name: 'Clear filters' }),
      ).toBeVisible()
      await check(page, 'messages filtered to nothing', size)

      await open('events')
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await check(page, 'events', size)
      await page.getByRole('button', { name: 'signed_up' }).click()
      await expect(
        page.getByRole('link', { name: 'Message: skipped' }),
      ).toBeVisible()
      await check(page, 'events drawer', size)

      await open('people')
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await check(page, 'people', size)
      await open('people?search=nobody')
      await expect(
        page.getByRole('button', { name: 'Clear filters' }),
      ).toBeVisible()
      await check(page, 'people filtered to nothing', size)

      await open(`people/${longUser}`)
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await check(page, 'person', size)
      // The headings of its narrow table used to print over each other.
      const heads = await page.locator('thead th').evaluateAll((cells) =>
        cells
          .filter((cell) => cell.checkVisibility())
          .map((cell) => {
            const text = document.createRange()
            text.selectNodeContents(cell)
            const box = cell.getBoundingClientRect()
            return {
              left: box.left,
              right: Math.min(box.right, text.getBoundingClientRect().right),
            }
          }),
      )
      expect(heads.length).toBeGreaterThan(1)
      for (const [index, head] of heads.slice(1).entries()) {
        expect(head.left).toBeGreaterThanOrEqual(heads[index]?.right ?? 0)
      }
      await page
        .getByRole('button', { name: 'Merge into another person…' })
        .click()
      await page.getByLabel('User id of the other person').fill('u_2')
      await page.getByRole('button', { name: 'Show what will move' }).click()
      await expect(
        page.getByRole('button', { name: 'Merge for good' }),
      ).toBeVisible()
      await check(page, 'person merge', size)

      await open('channels')
      await expect(page.getByText('Shop WhatsApp').first()).toBeVisible()
      await check(page, 'channels', size)
      await page.getByRole('button', { name: 'Send test' }).first().click()
      await check(page, 'channels send test', size)
      await close()
      await more('Shop WhatsApp')
      await page.getByRole('menuitem', { name: 'Templates' }).click()
      await expect(page.getByText('order_shipped')).toBeVisible()
      await check(page, 'channels templates', size)
      await close()
      await more('Shop WhatsApp')
      await page.getByRole('menuitem', { name: 'Delivery updates' }).click()
      await expect(
        page.getByText('Verify token', { exact: true }),
      ).toBeVisible()
      await check(page, 'channels delivery updates', size)
      await open('channels/new')
      await expect(page.getByRole('link', { name: /^Webhook/ })).toBeVisible()
      await check(page, 'channels new', size)
      await open('channels/new/whatsapp_cloud')
      await check(page, 'channels connect', size)
      await open(`channels/${whatsApp}/edit`)
      await check(page, 'channels edit', size)

      // A person changed something about that user.
      const off = await api(
        page,
        'POST',
        `/api/products/${productId}/users/${longUser}/suppressions/email`,
      )
      expect(off.status).toBe(200)
      await open('agents')
      await page.getByLabel('Key name').fill(longName)
      await page.getByRole('button', { name: 'Create key and copy' }).click()
      await expect(page.getByText('It is shown only once')).toBeVisible()
      await expect(
        page.getByRole('table', { name: 'Connected agents' }).locator('tr'),
      ).toHaveCount(3)
      await expect(
        page.getByText(`Unsubscribed ${longUser} from email`),
      ).toBeVisible()
      await check(page, 'agents', size)
      await page.getByRole('tab', { name: 'Cursor' }).click()
      await check(page, 'agents cursor', size)

      await open('settings')
      await expect(page.getByText('90 days')).toBeVisible()
      await check(page, 'settings', size)
      await open('settings/keys')
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await check(page, 'keys', size)
      await page
        .getByRole('button', { name: 'Create key', exact: true })
        .click()
      await check(page, 'keys create', size)
      await page.getByLabel('Key name').fill('Server two')
      await page
        .getByRole('button', { name: 'Create key', exact: true })
        .click()
      await expect(page.getByText('It will not be shown again')).toBeVisible()
      await check(page, 'keys new key', size)
    })

    test('what an agent asks a person for', async ({ page }) => {
      await logIn(page)
      const { productId, whatsApp } = await fullProduct(page)
      const key = await agentKey(page, productId, 'build')
      const rules = await listRules(page, productId)
      const live = rules.find((rule) => rule.name === longName)
      const url = async (tool: string, input: object) => {
        const answer = await toolJson(page, key, tool, input)
        return String(answer.approval_url ?? answer.url)
      }
      const update = await url('update_rule', {
        rule_id: live?.id,
        revision: 1,
        name: `New ${longName}`,
        wait_seconds: 5400,
        conditions: [{ path: `traits.${'plan_'.repeat(20)}`, op: 'exists' }],
        message: { text: `Hello {{ user.id }} ${'x'.repeat(200)}` },
      })
      const pages: [string, string, string][] = [
        ['approval update rule', update, 'What changes'],
        [
          'approval delete rule',
          await url('delete_rule', { rule_id: live?.id, revision: 1 }),
          'The rule',
        ],
        [
          'approval test message',
          await url('send_test_message', {
            channel_id: live?.channel_id,
            message: { text: 'x'.repeat(200) },
          }),
          'One real message',
        ],
        [
          'approval delete person',
          await url('delete_person', { user_id: longUser }),
          'Claude Code asks to delete the person',
        ],
        [
          'approval merge people',
          await url('merge_people', { user_id: longUser, into_user_id: 'u_2' }),
          'Claude Code asks to merge the person',
        ],
        [
          'write key from a link',
          await url('request_write_key', { name: longName }),
          'New write key',
        ],
        [
          'channel from a link',
          await url('request_channel_change', {
            channel_id: whatsApp,
            name: longName,
          }),
          'Edit Shop WhatsApp',
        ],
      ]
      for (const [name, link, heading] of pages) {
        await page.goto(new URL(link).pathname + new URL(link).search)
        await expect(
          page.getByRole('heading', { name: heading }).first(),
        ).toBeVisible()
        await check(page, name, size)
      }
      await page.goto(`/products/${productId}/agents`)
      await expect(
        page.getByRole('list', { name: 'Waiting for you' }).locator('li'),
      ).toHaveCount(5)
      await check(page, 'agents waiting', size)
      await page.goto(new URL(update).pathname)
      await page.getByRole('button', { name: 'Reject' }).click()
      await expect(page.getByText('Nothing was changed.')).toBeVisible()
      await check(page, 'approval rejected', size)
    })

    test('Home from the first step to the daily view, Test, and the question before turning on', async ({
      page,
    }) => {
      await logIn(page)
      const productId = await createProduct(page, `Shop ${longName}`)
      const home = `/products/${productId}/home`
      await page.getByRole('button', { name: 'Send a sample event' }).click()
      await expect(page.getByText('Sample signed_up received.')).toBeVisible()
      await check(page, 'home sample', size)

      const hook = await connect(page, productId, {
        kind: 'webhook',
        name: 'Orders hook',
        config: { url: receiver.url, secret: 'whsec_e2e_0123456789abcdef' },
      })
      const rule = await createRule(page, productId, {
        name: longName,
        event_name: 'signed_up',
        conditions: [{ path: 'properties.plan', op: 'eq', value: 'pro' }],
        channel_id: hook,
        message: { text: 'Hi {{ user.traits.first_name }}' },
        enabled: false,
      })
      const key = await writeKey(page, productId)
      const signUp = (properties: object) => ({
        event: 'signed_up',
        user_id: longUser,
        properties: { ...properties },
      })
      await sendEvents(page.request, key, [signUp({ plan: 'free' })])
      await waitForStored(page.request, productId, 2)
      await page.goto(home)
      await expect(page.getByText('3 of 5 done')).toBeVisible()
      await check(page, 'home steps', size)

      await page.goto(`/products/${productId}/rules/${rule.id}/test`)
      await page.getByRole('button', { name: 'Test', exact: true }).click()
      await expect(page.getByText('2 things stop it.')).toBeVisible()
      await check(page, 'rule test', size)
      await page.getByRole('button', { name: 'Turn on' }).click()
      await expect(page.getByRole('alertdialog')).toContainText(
        'would not match',
      )
      await check(page, 'rule turn on', size)
      await page.getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByRole('button', { name: 'Turn on' })).toBeFocused()

      // One message goes out and one is skipped; a live rule loses its channel.
      await api(page, 'PATCH', `/api/products/${productId}/rules/${rule.id}`, {
        enabled: true,
      })
      const removed = await connect(page, productId, {
        kind: 'fake',
        name: 'Old one',
        config: { account: 'Acme', token: 'good' },
      })
      await createRule(page, productId, {
        name: `Second ${longName}`,
        event_name: 'signed_up',
        channel_id: removed,
        message: { outcome: 'sent' },
      })
      await api(
        page,
        'DELETE',
        `/api/products/${productId}/channels/${removed}`,
      )
      await sendEvents(page.request, key, [
        { ...signUp({ plan: 'pro' }), traits: { first_name: 'Asha' } },
      ])
      await page.goto(home)
      await expect(
        page.getByRole('heading', { name: /^Last 7 days/ }),
      ).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText('its channel was removed')).toBeVisible()
      await check(page, 'home daily', size)
    })

    test('every old address goes to the new one and keeps its query', async ({
      page,
    }) => {
      await logIn(page)
      const productId = await createProduct(page, 'Shop')
      const base = `/products/${productId}`
      for (const [from, to] of [
        ['', '/home'],
        ['/setup?a=1', '/home?a=1'],
        [
          '/activity?status=failed&rule_id=r',
          '/messages?status=failed&rule_id=r',
        ],
        ['/keys?a=1', '/settings/keys?a=1'],
        ['/rules?a=1', '/flows?a=1'],
        ['/users/a%20b%3Fc%25?a=1', '/people/a%20b%3Fc%25?a=1'],
      ] as const) {
        await page.goto(`${base}${from}`)
        await expect(page).toHaveURL(`${base}${to}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      }
      await page.goto(`${base}/users/a%20b%3Fc%25`)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('a b?c%')
    })

    test('a drawer, a menu and a question work by keyboard, with a visible focus ring', async ({
      page,
    }) => {
      await logIn(page)
      const { productId } = await fullProduct(page)
      const tabTo = async (name: string) => {
        const target = page.getByRole('button', { name })
        await expect(target).toBeVisible()
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press('Tab')
          if (await target.evaluate((el) => el === document.activeElement)) {
            expect(
              await target.evaluate((el) => {
                const { outlineStyle, outlineWidth } = getComputedStyle(el)
                return `${outlineStyle} ${outlineWidth}`
              }),
            ).toBe('solid 2px')
            return target
          }
        }
        throw new Error(`Tab never reached "${name}"`)
      }

      await page.goto(`/products/${productId}/messages`)
      const row = await tabTo('u_2')
      await page.keyboard.press('Enter')
      const drawer = page.getByRole('dialog')
      await expect(drawer).toContainText('Scheduled for')
      await page.keyboard.press('Escape')
      await expect(drawer).toHaveCount(0)
      await expect(row).toBeFocused()

      await page.goto(`/products/${productId}/rules`)
      const more = await tabTo('More for Cart reminder')
      await page.keyboard.press('Enter')
      const items = page.getByRole('menuitem')
      await expect(items.first()).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(more).toBeFocused()
      await expect(items).toHaveCount(0)
      await page.keyboard.press('Enter')
      await expect(items.first()).toBeFocused()
      await page.keyboard.press('ArrowUp')
      await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeFocused()
      await page.keyboard.press('Enter')
      const question = page.getByRole('alertdialog')
      await expect(
        question.getByRole('button', { name: 'Cancel' }),
      ).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(question).toHaveCount(0)
      await expect(more).toBeFocused()
      await expect(
        page.getByRole('heading', { name: 'Cart reminder' }),
      ).toBeVisible()
    })
  })
}
