import type { Page } from '@playwright/test'
import { chooseMore, createProduct, expect, test } from './helpers'
import { sendEvents, waitForStored } from './ingest'
import {
  api,
  createRule,
  d1,
  type LocalReceiver,
  listRules,
  productWithWebhook,
  q,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/** KWIK-2178: who is where in a flow, taking a person out, and a rule that becomes a flow. On the port 5175 dev server. */

test.use({ actionTimeout: 10_000 })

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

test.beforeEach(() => {
  receiver.arrived.length = 0
})

const text = (id: string, channel_id: string, words = id) => ({
  id,
  type: 'message',
  channel_id,
  message: { text: words },
})
const wait = (id: string, seconds: number) => ({ id, type: 'wait', seconds })
const cart = (user_id: string) => ({ event: 'cart_abandoned', user_id })

type Flow = { id: string; status: string; people_inside: number }

/** A flow that is on. */
async function liveFlow(page: Page, productId: string, steps: unknown[]) {
  const base = `/api/products/${productId}/flows`
  const made = await api<{ flow: Flow }>(page, 'POST', base, {
    name: 'Cart reminder',
    draft: { trigger: { event: 'cart_abandoned' }, steps },
  })
  expect(made.status).toBe(201)
  const { id } = made.body.flow
  const done = await api(page, 'POST', `${base}/${id}/publish`, {})
  expect(done.status).toBe(200)
  return id
}

/**
 * How many have come to a wait. A person is inside a moment earlier, and the
 * step that then takes them to the wait would undo a `due_at` moved before it.
 */
const waiting = (page: Page, productId: string, flowId: string) =>
  expect.poll(
    async () => {
      const path = `/api/products/${productId}/flows/${flowId}/people`
      const { body } = await api<{ steps: { waiting: number }[] }>(
        page,
        'GET',
        path,
      )
      return body.steps.reduce((sum, step) => sum + step.waiting, 0)
    },
    { timeout: 20_000 },
  )

const texts = () =>
  receiver.arrived.flatMap(({ body }) => {
    // Connecting the channel only asks whether it answers.
    const { text, user } = JSON.parse(body) as {
      text?: string
      user?: { id: string }
    }
    return user && text ? [`${user.id}: ${text}`] : []
  })

async function cron(page: Page) {
  const response = await page.request.get(
    '/cdn-cgi/handler/scheduled?cron=*+*+*+*+*',
  )
  expect(response.status()).toBe(200)
}

const answer = (page: Page, button: string) =>
  page
    .getByRole('alertdialog')
    .getByRole('button', { name: button, exact: true })
    .click()

for (const { name: size, width, height } of sizes) {
  const phone = size === 'phone'
  test.describe(size, () => {
    test.use({ viewport: { width, height } })

    test('12.1, 12.2, 12.4: the counts, the people at a step, removing one, and stopping an old version', async ({
      page,
    }) => {
      const { productId, channelId } = await productWithWebhook(
        page,
        receiver.url,
      )
      const flowId = await liveFlow(page, productId, [
        wait('w1', 3600),
        text('m1', channelId),
        {
          id: 'c1',
          type: 'condition',
          all: [{ event: 'order_paid', op: 'happened' }],
          yes: [{ id: 'e1', type: 'end' }],
          no: [wait('w2', 86_400), text('m2', channelId)],
        },
      ])
      const key = await writeKey(page, productId)
      await sendEvents(page.request, key, [cart('u_goes'), cart('u_stays')])
      await waiting(page, productId, flowId).toBe(2)
      d1(
        `UPDATE flow_runs SET due_at = ${Date.now() - 1000} WHERE product_id = ${q(productId)} AND user_id = 'u_goes'`,
      )
      await cron(page)
      await expect.poll(texts, { timeout: 20_000 }).toEqual(['u_goes: m1'])
      // More than a page of people at the first wait.
      d1(
        `INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry, step_id, due_at, status, created_at, updated_at)
         SELECT 'run_' || n.value || r.id, r.product_id, r.flow_id, r.version_id, r.event_id, 'u_more_' || n.value, r.entry, r.step_id, r.due_at + n.value * 1000, 'active', r.created_at, r.updated_at
         FROM flow_runs r, (WITH RECURSIVE i(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM i WHERE value < 54) SELECT value FROM i) n
         WHERE r.product_id = ${q(productId)} AND r.user_id = 'u_stays'`,
      )

      // From the list, through the number of people inside.
      await page.goto(`/products/${productId}/flows`)
      await page.getByRole('link', { name: '56 people inside' }).click()
      await expect(page.getByRole('tab', { name: 'People' })).toHaveAttribute(
        'aria-selected',
        'true',
      )
      const step = (id: string) => page.locator(`[data-part="${id}"]`)
      await expect(step('w1')).toContainText('waiting here 55 · passed 1')
      await expect(step('m1')).toContainText('waiting here 0 · passed 1')
      await expect(step('c1')).toContainText('waiting here 0 · passed 1')
      await expect(step('w2')).toContainText('waiting here 1 · passed 0')
      await check(page, 'flow people', size)

      const open = (id: string) => step(id).getByRole('button').click()
      const close = async () => {
        if (phone) {
          await page.getByRole('button', { name: 'Close', exact: true }).click()
        }
      }
      const people = page.getByRole('table', { name: 'People at this step' })
      await open('w1')
      await expect(people.locator('tbody tr')).toHaveCount(50)
      await expect(people.locator('tbody tr').first()).toContainText('u_stays')
      await check(page, 'flow people at step', size)
      await page.getByRole('button', { name: 'More', exact: true }).click()
      await expect(people.locator('tbody tr')).toHaveCount(55)
      await close()
      await open('m1')
      await expect(page.getByText(/^Nobody waits here: people/)).toBeVisible()
      await close()
      await open('w2')
      await expect(people.locator('tbody tr')).toHaveCount(1)

      // The person's page, and out of the flow.
      await people.getByRole('link', { name: 'u_goes' }).click()
      const flows = page.getByRole('list', { name: 'In flows' })
      await expect(flows).toContainText('Cart reminder')
      await expect(flows).toContainText(/Wait 1 day, until /)
      await check(page, 'person in flows', size)
      await flows.getByRole('button', { name: 'Remove from flow' }).click()
      await expect(page.getByRole('alertdialog')).toContainText(
        'Remove "u_goes" from "Cart reminder"?',
      )
      await answer(page, 'Remove from flow')
      await expect(page.getByText('In no flow now.')).toBeVisible()
      await expect(
        page.getByText('Left: someone removed this person from the flow.'),
      ).toBeVisible()
      await page.goto(`/products/${productId}/agents`)
      await expect(
        page.getByText('Removed u_goes from the flow "Cart reminder"'),
      ).toBeVisible()

      // A new version, and nobody left on the old one.
      const base = `/api/products/${productId}/flows/${flowId}`
      const edited = await api(page, 'PATCH', base, {
        draft: {
          trigger: { event: 'cart_abandoned' },
          steps: [wait('w3', 7200), text('m1', channelId)],
        },
      })
      expect(edited.status).toBe(200)
      await page.goto(`/products/${productId}/flows/${flowId}`)
      await page.getByRole('button', { name: 'Publish changes' }).click()
      await expect(
        page.getByRole('radio', { name: /^Let them finish/ }),
      ).toBeChecked()
      await page
        .getByRole('radio', { name: 'Stop everyone on the old version (55)' })
        .check()
      await check(page, 'flow publish and stop', size)
      await answer(page, 'Publish changes')
      await expect(page.getByText('0 people inside')).toBeVisible()
      await page.getByRole('tab', { name: 'People' }).click()
      await expect(step('w3')).toContainText('waiting here 0')
      await expect(step('w1')).toHaveCount(0)
    })

    test('12.3, 12.5: a rule becomes a flow with a message still waiting, and the flow is copied', async ({
      page,
    }) => {
      const { productId, channelId } = await productWithWebhook(
        page,
        receiver.url,
      )
      const other = await createProduct(page, 'Second shop')
      const rule = await createRule(page, productId, {
        name: 'Cart rule',
        event_name: 'cart_abandoned',
        channel_id: channelId,
        message: { text: 'Come back' },
        wait_seconds: 3600,
      })
      const key = await writeKey(page, productId)
      await sendEvents(page.request, key, [cart('u_before')])
      await waitForStored(page.request, productId, 1)

      await page.goto(`/products/${productId}/flows`)
      await chooseMore(page, 'Cart rule', 'Convert to flow')
      await expect(page).toHaveURL(/\/flows\/flow_/)
      const flowUrl = page.url()
      await expect(
        page.getByText('Made from the rule "Cart rule", which goes on'),
      ).toBeVisible()
      await expect(page.getByText('Draft', { exact: true })).toBeVisible()
      await check(page, 'flow from rule', size)
      // The rule is as it was, and its page finds the same draft.
      expect(await listRules(page, productId)).toMatchObject([
        { id: rule.id, enabled: true },
      ])
      await page.goto(`/products/${productId}/rules/${rule.id}`)
      await page.getByRole('button', { name: 'Convert to flow' }).click()
      await expect(page).toHaveURL(flowUrl)

      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText('It takes over from the rule')
      await expect(dialog).toContainText(
        'What the rule still has waiting (1) goes out.',
      )
      // There is no old version of the flow to stop.
      await expect(dialog.getByRole('radio')).toHaveCount(0)
      await check(page, 'flow takes over', size)
      await answer(page, 'Turn on')
      await expect(
        page.getByText('1 message of the rule "Cart rule" is still waiting.'),
      ).toBeVisible()
      expect(await listRules(page, productId)).toEqual([])
      await page.goto(`/products/${productId}/rules/${rule.id}`)
      await expect(
        page.getByRole('heading', { name: 'This rule is now a flow' }),
      ).toBeVisible()
      await check(page, 'rule is a flow', size)
      await page.getByRole('link', { name: 'Open the flow' }).click()
      await expect(page).toHaveURL(flowUrl)

      // One event from before and one from after: a message each.
      await sendEvents(page.request, key, [cart('u_after')])
      await expect(page.getByText('1 person inside')).toBeVisible({
        timeout: 20_000,
      })
      await waiting(page, productId, flowUrl.split('/').at(-1) ?? '').toBe(1)
      const past = Date.now() - 1000
      d1(
        `UPDATE flow_runs SET due_at = ${past} WHERE product_id = ${q(productId)} AND status = 'active'`,
      )
      d1(
        `UPDATE deliveries SET due_at = ${past} WHERE product_id = ${q(productId)} AND status = 'scheduled'`,
      )
      await cron(page)
      await expect
        .poll(() => texts().sort(), { timeout: 20_000 })
        .toEqual(['u_after: Come back', 'u_before: Come back'])
      await page.goto(`/products/${productId}/messages`)
      await expect(
        page.getByRole('table').first().locator('tbody tr'),
      ).toHaveCount(2)

      await page.goto(flowUrl)
      await chooseMore(page, 'Cart rule', 'Copy to another product')
      await expect(page.getByRole('combobox', { name: 'Product' })).toHaveValue(
        other,
      )
      await check(page, 'flow copy', size)
      await answer(page, 'Copy')
      await expect(page).toHaveURL(new RegExp(`/products/${other}/flows/flow_`))
      await expect(
        page.getByRole('button', { name: /^Message · no channel/ }),
      ).toBeVisible()
      await expect(page.getByText('Has a problem')).toBeVisible()
    })
  })
}
