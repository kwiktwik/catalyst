import type { Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'
import { sendEvents, waitForStored } from './ingest'
import {
  api,
  createRule,
  d1,
  type LocalReceiver,
  q,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * KWIK-2177: from each screen to a flow's message, its reason and the person,
 * with the configuration that ships. One message of the flow is sent, the
 * next one skipped, because the person has no first name.
 */

test.use({ actionTimeout: 10_000 })

let inbox: LocalReceiver

test.beforeAll(async () => {
  inbox = await startLocalReceiver()
})

test.afterAll(async () => {
  await inbox.close()
})

async function post<T>(page: Page, path: string, body: unknown): Promise<T> {
  const answer = await api<T>(page, 'POST', path, body)
  expect(answer.status).toBeLessThan(300)
  return answer.body
}

async function shop(page: Page) {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  const base = `/api/products/${productId}`
  const { channel } = await post<{ channel: { id: string } }>(
    page,
    `${base}/channels`,
    {
      kind: 'webhook',
      name: 'Orders hook',
      config: { url: inbox.url, secret: 'whsec_e2e_0123456789abcdef' },
    },
  )
  return { productId, base, channelId: channel.id }
}

const message = (id: string, channel_id: string, text: string) => ({
  id,
  type: 'message',
  channel_id,
  message: { text },
})

const reminder = (channelId: string) => ({
  name: 'Cart reminder',
  draft: {
    trigger: { event: 'cart_abandoned' },
    steps: [
      message('m1', channelId, 'Your cart is waiting'),
      { id: 'w1', type: 'wait', seconds: 3600 },
      message('m2', channelId, 'Last call, {{ user.traits.first_name }}'),
    ],
  },
})

/** `u_1` went through the flow, on an event a rule listens to as well. */
async function sentAndSkipped(page: Page) {
  const { productId, base, channelId } = await shop(page)
  await createRule(page, productId, {
    name: 'Tell the team',
    event_name: 'cart_abandoned',
    channel_id: channelId,
    message: { text: 'A cart' },
  })
  const { flow } = await post<{ flow: { id: string } }>(
    page,
    `${base}/flows`,
    reminder(channelId),
  )
  await post(page, `${base}/flows/${flow.id}/publish`, {})
  const key = await writeKey(page, productId)
  await sendEvents(page.request, key, [
    { event: 'cart_abandoned', user_id: 'u_1', event_id: 'cart:1' },
  ])
  await waitForStored(page.request, productId, 1)
  const statuses = async () =>
    (
      await api<{ deliveries: { status: string; flow_id: string | null }[] }>(
        page,
        'GET',
        `${base}/deliveries?rule_id=${flow.id}`,
      )
    ).body.deliveries
      .map((one) => one.status)
      .sort()
  await expect.poll(statuses, { timeout: 30_000 }).toEqual(['sent'])
  d1(
    `UPDATE flow_runs SET due_at = ${Date.now() - 1000} WHERE product_id = ${q(productId)}`,
  )
  await page.request.get('/cdn-cgi/handler/scheduled?cron=*+*+*+*+*')
  await expect.poll(statuses, { timeout: 30_000 }).toEqual(['sent', 'skipped'])
  return { productId, flowId: flow.id }
}

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } })
    test.setTimeout(90_000)

    test('11.1, 11.2: a flow’s message, its reason and the person are found from every screen', async ({
      page,
    }) => {
      const { productId, flowId } = await sentAndSkipped(page)
      const to = (path: string) => page.goto(`/products/${productId}/${path}`)
      const drawer = page.getByRole('dialog')
      const why =
        'The message uses {{ user.traits.first_name }}, this user has no value for it, and it has no default.'
      /** The open message says why, and leads to the person and to its step in the flow. */
      const reads = async () => {
        await expect(drawer).toContainText(why)
        await expect(drawer.getByRole('link', { name: 'u_1' })).toHaveAttribute(
          'href',
          `/products/${productId}/people/u_1`,
        )
        await expect(
          drawer.getByRole('link', { name: 'Edit message' }),
        ).toHaveAttribute(
          'href',
          `/products/${productId}/flows/${flowId}?step=m2`,
        )
      }

      // The list: both kinds, and from a flow to its messages.
      await to('flows')
      const list = page.getByRole('list', { name: 'Flows and rules' })
      const row = (name: string) =>
        list
          .getByRole('listitem')
          .filter({ has: page.getByRole('heading', { name }) })
      await expect(row('Cart reminder')).toContainText(
        'When cart_abandoned, every time, send 2 messages',
      )
      await expect(row('Cart reminder')).toContainText('0 people inside')
      await expect(row('Tell the team')).toContainText('1 sent in 7 days')
      await check(page, 'flows and rules', size)
      await row('Cart reminder')
        .getByRole('link', { name: '1 sent in 7 days' })
        .click()

      // Messages, filtered to the flow.
      const filter = page.getByLabel('Rule or flow')
      await expect(filter).toHaveValue(flowId)
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await filter.selectOption({ label: 'All rules and flows' })
      await expect(page.locator('tbody tr')).toHaveCount(3)
      await filter.selectOption({ label: 'Cart reminder' })
      await expect(page.locator('tbody tr')).toHaveCount(2)
      await page
        .locator('tbody tr')
        .filter({ hasText: 'Skipped' })
        .getByRole('button')
        .click()
      await reads()
      await expect(
        drawer.getByRole('list', { name: 'What happened' }),
      ).toContainText('Entered "Cart reminder"')
      await check(page, 'messages drawer flow', size)

      // Its fix opens that step of the flow.
      await drawer.getByRole('link', { name: 'Edit message' }).click()
      await expect(
        page.getByRole('heading', { name: 'Step 3: Message' }),
      ).toBeVisible()

      // The event: a line for the flow and one for the rule.
      await to('events')
      await page
        .locator('tbody tr')
        .getByRole('button', { name: 'cart_abandoned' })
        .click()
      const did = page.getByRole('list', { name: 'What this event did' })
      await expect(did.getByRole('listitem')).toHaveCount(2)
      await expect(did).toContainText('Cart reminder: started.')
      await expect(did).toContainText('Message 1: sent')
      await check(page, 'events drawer flow', size)
      await did.getByRole('link', { name: 'Message 2: skipped' }).click()
      await reads()

      // The person: the whole way in one timeline, newest first.
      await drawer.getByRole('link', { name: 'u_1' }).click()
      const rows = page
        .getByRole('table', { name: 'Timeline' })
        .locator('tbody tr')
      await expect(rows).toHaveCount(7)
      for (const [index, text] of [
        [0, 'Came to the end of the flow.'],
        [1, 'Message: Cart reminder'],
        [2, 'Waited 1 hour.'],
        [6, 'cart_abandoned'],
      ] as const) {
        await expect(rows.nth(index)).toContainText(text)
      }
      await expect(rows.filter({ hasText: 'Entered the flow.' })).toHaveCount(1)
      await check(page, 'person flow', size)
      await rows.nth(1).getByRole('button').click()
      await reads()

      // Home: the latest messages, and what needs attention.
      d1(
        `UPDATE event_names SET last_seen_at = ${Date.now() - 9 * 86_400_000} WHERE product_id = ${q(productId)}`,
      )
      await to('home')
      const attention = page.getByRole('region', { name: 'Needs attention' })
      const silent = attention
        .getByRole('listitem')
        .filter({ hasText: '"Cart reminder" is on, but the last' })
      await expect(
        silent.getByRole('link', { name: 'Open flow' }),
      ).toHaveAttribute('href', `/products/${productId}/flows/${flowId}`)
      await check(page, 'home daily flow', size)
      await page
        .getByRole('region', { name: 'Latest messages' })
        .locator('tbody tr')
        .filter({ hasText: 'Skipped' })
        .getByRole('button')
        .click()
      await reads()
    })

    test('11.2: Home’s steps 3 to 5 with a flow and no rule', async ({
      page,
    }) => {
      const { productId, base, channelId } = await shop(page)
      const key = await writeKey(page, productId)
      await sendEvents(page.request, key, [
        { event: 'cart_abandoned', user_id: 'u_1' },
      ])
      await waitForStored(page.request, productId, 1)
      const home = `/products/${productId}/home`
      await page.goto(home)
      await expect(page.getByText('2 of 5 done')).toBeVisible()
      await check(page, 'home step write', size)
      await page.getByRole('link', { name: 'Create flow' }).click()
      await expect(
        page.getByRole('heading', { name: 'New flow' }),
      ).toBeVisible()

      const { flow } = await post<{ flow: { id: string } }>(
        page,
        `${base}/flows`,
        reminder(channelId),
      )
      await page.goto(home)
      await expect(page.getByText('3 of 5 done')).toBeVisible()
      await page.getByRole('link', { name: 'Test', exact: true }).click()
      await expect(
        page.getByRole('heading', { name: 'Test', exact: true }),
      ).toBeVisible()
      await post(page, `${base}/flows/${flow.id}/test`, {
        event_id: (
          await api<{ events: { event_id: string }[] }>(
            page,
            'GET',
            `${base}/events`,
          )
        ).body.events[0]?.event_id,
      })
      await page.goto(home)
      await expect(page.getByText('4 of 5 done')).toBeVisible()
      await check(page, 'home step turn on flow', size)
      await page.getByRole('link', { name: 'Open flow' }).click()
      await expect(
        page.getByRole('heading', { name: 'Cart reminder', level: 1 }),
      ).toBeVisible()
      await post(page, `${base}/flows/${flow.id}/publish`, {})
      await page.goto(home)
      await expect(page.getByText('5 of 5 done')).toBeVisible()
    })
  })
}
