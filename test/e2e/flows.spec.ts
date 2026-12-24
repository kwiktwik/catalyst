import type { Page } from '@playwright/test'
import { accountId, phoneNumberId } from '../fixtures/whatsapp-templates'
import { createProduct, expect, logIn, test } from './helpers'
import { sendEvents, waitForStored } from './ingest'
import {
  api,
  d1,
  type LocalReceiver,
  q,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * KWIK-2176: the flow builder, on the port 5175 dev server. Emails go to a receiver the spec starts
 * (`channels-worker.ts`). Waits end by moving `due_at`, and the dev server
 * runs a cron only when it is asked to.
 */

test.use({ actionTimeout: 10_000 })

let inbox: LocalReceiver

test.beforeAll(async () => {
  inbox = await startLocalReceiver()
})

test.afterAll(async () => {
  await inbox.close()
})

test.beforeEach(() => {
  inbox.arrived.length = 0
})

type Shop = { productId: string; channelId: string; key: string }

async function shop(page: Page): Promise<Shop> {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  const port = /r-(\d+)\./.exec(inbox.url)?.[1]
  const made = await api<{ channel: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/channels`,
    {
      kind: 'email_resend',
      name: 'Shop email',
      config: { api_key: `re_e2e_${port}`, from: 'shop@mail.example.com' },
    },
  )
  expect(made.status).toBe(201)
  return {
    productId,
    channelId: made.body.channel.id,
    key: await writeKey(page, productId),
  }
}

const cart = (user_id: string, plan = 'pro', cart_value = 900) => ({
  event: 'cart_abandoned',
  user_id,
  traits: { email: `${user_id}@example.com`, plan },
  properties: { cart_value },
})

type FlowJson = {
  id: string
  name: string
  status: string
  revision: number
  live_version: number | null
  people_inside: number
  draft: {
    trigger: { event: string; conditions: unknown[] }
    exit_events: string[]
    steps: Array<Record<string, unknown> & { id: string; type: string }>
  }
}

async function readFlow(page: Page, { productId }: Shop, id: string) {
  const { body } = await api<{ flow: FlowJson }>(
    page,
    'GET',
    `/api/products/${productId}/flows/${id}`,
  )
  return body.flow
}

const email = (id: string, channel_id: string, subject: string) => ({
  id,
  type: 'message',
  channel_id,
  message: { subject, html: `<p>${subject}</p>` },
})
const wait = (id: string, seconds = 3600) => ({ id, type: 'wait', seconds })

/** A flow made over the API, open in the builder. */
async function openFlow(
  page: Page,
  { productId }: Shop,
  steps: unknown[],
  more: object = {},
) {
  const made = await api<{ flow: FlowJson }>(
    page,
    'POST',
    `/api/products/${productId}/flows`,
    {
      name: 'Cart reminder',
      draft: { trigger: { event: 'cart_abandoned' }, steps, ...more },
    },
  )
  expect(made.status).toBe(201)
  await page.goto(`/products/${productId}/flows/${made.body.flow.id}`)
  await expect(
    page.getByRole('heading', { name: 'Cart reminder', level: 1 }),
  ).toBeVisible()
  return made.body.flow.id
}

const publish = async (page: Page, { productId }: Shop, id: string) => {
  const done = await api(
    page,
    'POST',
    `/api/products/${productId}/flows/${id}/publish`,
    {},
  )
  expect(done.status).toBe(200)
}

/** Every wait of the product is over: its people go on, and messages go out. */
async function endWaits(page: Page, { productId }: Shop) {
  d1(
    `UPDATE flow_runs SET due_at = ${Date.now() - 1000} WHERE product_id = ${q(productId)} AND status = 'active' AND due_at IS NOT NULL`,
  )
  const response = await page.request.get(
    '/cdn-cgi/handler/scheduled?cron=*+*+*+*+*',
  )
  expect(response.status()).toBe(200)
}

const mails = () =>
  inbox.arrived.flatMap(({ body }) => {
    // Connecting the channel only asks whether the key works.
    if (body === '') return []
    const mail = JSON.parse(body) as { to: string | string[]; subject: string }
    return `${[mail.to].flat().join()}: ${mail.subject}`
  })

const saved = (page: Page) =>
  expect(
    page
      .getByRole('status')
      .filter({ hasText: /^Saved$/ })
      .first(),
  )
    // 10.2: within 2 seconds, and a little for the browser.
    .toBeVisible({ timeout: 3000 })

const add = async (page: Page, where: string, what: string) => {
  await page
    .getByRole('button', { name: `Add a step ${where}`, exact: true })
    .click()
  await page.getByRole('menuitem', { name: new RegExp(`^${what}`) }).click()
}

const stepButtons = (page: Page) =>
  page.locator('[data-part]:not([data-part^=":"]) > div > button:not([role])')

const answer = (page: Page, button: string) =>
  page
    .getByRole('alertdialog')
    .getByRole('button', { name: button, exact: true })
    .click()

for (const { name: size, width, height } of sizes) {
  const phone = size === 'phone'
  /** On a phone the settings are over the steps. */
  const close = async (page: Page) => {
    if (phone) await page.getByRole('button', { name: 'Close' }).click()
  }

  test.describe(size, () => {
    test.use({ viewport: { width, height } })
    test.setTimeout(120_000)

    test('10.1–10.5: builds the cart reminder, tests it, turns it on; the message arrives and order_paid ends it', async ({
      page,
    }) => {
      const demo = await shop(page)
      await sendEvents(page.request, demo.key, [
        cart('u_test'),
        { event: 'order_paid', user_id: 'u_other' },
      ])
      await waitForStored(page.request, demo.productId, 2)

      await page.goto(`/products/${demo.productId}/home`)
      await page.getByRole('link', { name: 'Flows' }).click()
      await expect(
        page.getByRole('heading', { name: 'No flows yet' }),
      ).toBeVisible()
      await check(page, 'flows empty', size)
      await page.getByRole('link', { name: 'New flow' }).click()
      await expect(page.getByRole('button', { name: /^Welcome/ })).toBeVisible()
      await check(page, 'flows new', size)
      await page
        .getByRole('button', { name: /^Reminder that stops when done/ })
        .click()

      // The start: the events the app has sent are filled in.
      const start = page.getByRole('button', {
        name: /^When cart_abandoned arrives/,
      })
      await expect(start).toBeVisible()
      await start.click()
      await page.getByLabel('Name of the flow').fill('Cart reminder')
      await page.getByRole('button', { name: 'Add condition' }).click()
      await page.getByLabel('Condition 1 field').fill('properties.cart_value')
      await page
        .getByLabel('Condition 1 comparison')
        .selectOption({ label: 'is at least' })
      await page.getByLabel('Condition 1 value', { exact: true }).fill('500')
      await saved(page)
      await check(page, 'flow start settings', size)
      await close(page)
      await expect(
        page.getByRole('heading', { name: 'Cart reminder', level: 1 }),
      ).toBeVisible()
      await expect(
        page.getByRole('button', {
          name: 'Leaves early when order_paid arrives',
        }),
      ).toBeVisible()

      const write = async (subject: string) => {
        await page.getByLabel('Subject').fill(subject)
        await page
          .getByLabel('HTML body')
          .fill('<p>{{ event.properties.cart_value }}</p>')
      }
      await page.getByRole('button', { name: /^Message · Shop email/ }).click()
      await write('You left something')
      await expect(page.getByText('900')).toBeVisible()
      await saved(page)
      await check(page, 'flow message settings', size)
      await close(page)

      await add(page, 'after step 2', 'Wait')
      await page.getByRole('button', { name: '1 day', exact: true }).click()
      await check(page, 'flow wait settings', size)
      await close(page)

      await add(page, 'after step 3', 'Condition')
      await page.getByLabel('Condition 1 field').fill('traits.plan')
      await page.getByLabel('Condition 1 value', { exact: true }).fill('pro')
      await check(page, 'flow condition settings', size)
      await close(page)
      await add(page, 'at the start of Yes in step 4', 'Message')
      await write('A gift for you')
      await close(page)
      await add(page, 'at the start of No in step 4', 'End')
      await close(page)
      await saved(page)
      await expect(page.getByText('Has a problem')).toHaveCount(0)
      await check(page, 'flow built', size)

      // It is stored as it is on the screen.
      await page.reload()
      await expect(stepButtons(page)).toHaveText([
        /^Wait 1 hour/,
        /^Message · Shop email.*You left something/,
        /^Wait 1 day/,
        /^If traits\.plan is "pro"/,
        /^Message · Shop email.*A gift for you/,
        /^End/,
      ])

      // Test: the path on the steps, and nothing is sent.
      await page.getByRole('button', { name: 'Test', exact: true }).click()
      await page.getByRole('button', { name: 'Show the path' }).click()
      await expect(page.getByText('u_test would go this way.')).toBeVisible()
      await expect(page.getByText('A gift for you').last()).toBeVisible()
      await check(page, 'flow test', size)
      if (phone) {
        await page.getByRole('button', { name: 'See it on the steps' }).click()
      }
      await expect(page.getByText('Starts here')).toBeVisible()
      await expect(page.getByText('Would send')).toHaveCount(2)
      await expect(page.getByText('Goes to Yes')).toBeVisible()
      await expect(page.getByText('Not on this path')).toHaveCount(1)
      await check(page, 'flow path', size)
      expect(mails()).toEqual([])

      // Send to me: one typed address, after a question that names it.
      if (phone) {
        await page.getByRole('button', { name: 'Test', exact: true }).click()
      }
      await page.getByLabel('Your email').fill('me@example.com')
      await page.getByRole('button', { name: 'Send 2 messages to me' }).click()
      await expect(
        page.getByRole('alertdialog', {
          name: 'Send 2 messages to me@example.com?',
        }),
      ).toBeVisible()
      await check(page, 'flow send question', size)
      await answer(page, 'Cancel')
      expect(mails()).toEqual([])
      // Taking the picture made the window one pixel wide for a moment, which
      // moves the settings between the page and a drawer and empties this.
      await page.getByLabel('Your email').fill('me@example.com')
      await page.getByRole('button', { name: 'Send 2 messages to me' }).click()
      await answer(page, 'Send')
      await expect(page.getByText('Shop email: sent.')).toHaveCount(2)
      expect(mails()).toEqual([
        'me@example.com: You left something',
        'me@example.com: A gift for you',
      ])
      inbox.arrived.length = 0
      await close(page)

      // On, with the number of people inside.
      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      await expect(page.getByRole('alertdialog')).toContainText(
        'Nobody is inside now.',
      )
      await check(page, 'flow turn on', size)
      await answer(page, 'Turn on')
      await expect(page.getByText('On', { exact: true })).toBeVisible()
      await expect(
        page.getByRole('button', { name: 'Turn on', exact: true }),
      ).toHaveCount(0)

      await sendEvents(page.request, demo.key, [
        cart('u_buys'),
        cart('u_waits'),
        cart('u_small', 'pro', 20),
      ])
      await expect(page.getByText('2 people inside')).toBeVisible({
        timeout: 20_000,
      })
      await sendEvents(page.request, demo.key, [
        { event: 'order_paid', user_id: 'u_buys' },
      ])
      await expect(page.getByText('1 person inside')).toBeVisible({
        timeout: 20_000,
      })
      await endWaits(page, demo)
      await expect
        .poll(mails, { timeout: 20_000 })
        .toEqual(['u_waits@example.com: You left something'])
      await endWaits(page, demo)
      await expect
        .poll(mails, { timeout: 20_000 })
        .toEqual([
          'u_waits@example.com: You left something',
          'u_waits@example.com: A gift for you',
        ])
      await expect(page.getByText('0 people inside')).toBeVisible({
        timeout: 20_000,
      })
    })

    test('10.5: Publish changes and both ways to turn off say how many people are inside', async ({
      page,
    }) => {
      const demo = await shop(page)
      const id = await openFlow(page, demo, [
        wait('w1'),
        email('m1', demo.channelId, 'First'),
      ])
      await publish(page, demo, id)
      await sendEvents(page.request, demo.key, [cart('u_1'), cart('u_2')])
      await expect(page.getByText('2 people inside')).toBeVisible({
        timeout: 20_000,
      })

      await page.getByRole('button', { name: /^Message · Shop email/ }).click()
      await page.getByLabel('Subject').fill('Second')
      await saved(page)
      await close(page)
      await expect(page.getByText('On, with unpublished changes')).toBeVisible()
      await check(page, 'flow unpublished changes', size)
      await page.getByRole('button', { name: 'Publish changes' }).click()
      await expect(page.getByRole('alertdialog')).toContainText(
        '2 people are inside. New people get the new version.',
      )
      // KWIK-2178 12.4: what happens to them is asked; they finish unless told otherwise.
      await expect(
        page.getByRole('radio', { name: /^Let them finish/ }),
      ).toBeChecked()
      await check(page, 'flow publish', size)
      await answer(page, 'Publish changes')
      await expect(page.getByText('On', { exact: true })).toBeVisible()
      expect((await readFlow(page, demo, id)).live_version).toBe(2)

      // Let them finish: nobody new enters, and they stay on their version.
      const turnOff = page.getByRole('button', {
        name: 'Turn off',
        exact: true,
      })
      await turnOff.click()
      await expect(page.getByLabel('Stop everyone now')).toBeChecked()
      await page.getByLabel('Let the 2 people inside finish').check()
      await check(page, 'flow turn off', size)
      await answer(page, 'Turn off')
      await expect(page.getByText('Finishing', { exact: true })).toBeVisible()
      await check(page, 'flow finishing', size)
      await sendEvents(page.request, demo.key, [cart('u_late')])
      await waitForStored(page.request, demo.productId, 3)
      await endWaits(page, demo)
      await expect
        .poll(() => mails().sort(), { timeout: 20_000 })
        .toEqual(['u_1@example.com: First', 'u_2@example.com: First'])
      await endWaits(page, demo)
      await expect(page.getByText('Off', { exact: true })).toBeVisible({
        timeout: 20_000,
      })

      // Stop everyone now, the choice that is made already.
      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      await answer(page, 'Turn on')
      await sendEvents(page.request, demo.key, [cart('u_3')])
      await expect(page.getByText('1 person inside')).toBeVisible({
        timeout: 20_000,
      })
      await turnOff.click()
      await answer(page, 'Turn off')
      await expect(page.getByText('Off', { exact: true })).toBeVisible()
      await expect(page.getByText('0 people inside')).toBeVisible()
      inbox.arrived.length = 0
      await endWaits(page, demo)
      expect(mails()).toEqual([])

      await page.getByRole('button', { name: 'More for Cart reminder' }).click()
      await page.getByRole('menuitem', { name: 'Delete' }).click()
      await check(page, 'flow delete', size)
      await answer(page, 'Delete')
      await expect(
        page.getByRole('heading', { name: 'No flows yet' }),
      ).toBeVisible()
    })

    test('10.1, 10.6: a problem is named on its step, and two messages with no wait between them get a warning', async ({
      page,
    }) => {
      const demo = await shop(page)
      const id = await openFlow(page, demo, [
        email('m1', demo.channelId, 'One'),
        email('m2', demo.channelId, 'Two'),
        { id: 'w1', type: 'wait', seconds: null },
      ])
      const order = /There is no wait between this message/
      await expect(
        page.locator('[data-part="m2"]').getByText(order),
      ).toBeVisible()
      await expect(page.getByText('Has a problem')).toBeVisible()
      await expect(
        page.locator('[data-part="w1"]').getByText('Enter how long to wait.'),
      ).toBeVisible()
      await check(page, 'flow with a problem', size)

      // Turning it on opens what is wrong instead.
      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      await expect(
        page.getByRole('heading', { name: 'Step 3: Wait' }),
      ).toBeVisible()
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      await page.getByRole('button', { name: '1 hour', exact: true }).click()
      await saved(page)
      await close(page)
      await expect(page.getByText('Has a problem')).toHaveCount(0)

      await add(page, 'after step 1', 'Wait')
      await close(page)
      await saved(page)
      await expect(page.getByText(order)).toHaveCount(0)
      expect(
        (await readFlow(page, demo, id)).draft.steps.map((step) => step.type),
      ).toEqual(['message', 'wait', 'message', 'wait'])
    })

    test('10.7: steps are added, moved and removed by keyboard', async ({
      page,
    }) => {
      const demo = await shop(page)
      const id = await openFlow(page, demo, [
        wait('w1'),
        { id: 'c1', type: 'condition', all: [], yes: [], no: [] },
      ])
      const { keyboard } = page
      const inOrder = async () => {
        await saved(page)
        const tell = (steps: FlowJson['draft']['steps']): string =>
          steps
            .map((step) =>
              step.type === 'condition'
                ? `condition(${tell(step.yes as never)}|${tell(step.no as never)})`
                : step.type,
            )
            .join(' ')
        return tell((await readFlow(page, demo, id)).draft.steps)
      }

      await page
        .getByRole('button', { name: 'Add a step at the start', exact: true })
        .focus()
      await keyboard.press('Enter')
      await expect(
        page.getByRole('menuitem', { name: 'Message' }),
      ).toBeFocused()
      await keyboard.press('End')
      await keyboard.press('Enter')
      await expect(
        page.getByRole('heading', { name: 'Step 1: End' }),
      ).toBeVisible()
      // Escape goes back from the settings to the step.
      await keyboard.press('Escape')
      await expect(page.getByRole('button', { name: /^End/ })).toBeFocused()
      expect(await inOrder()).toBe('end wait condition(|)')

      const more = page.getByRole('button', { name: /^More for step \d, End/ })
      const move = async (keys: string[]) => {
        await more.focus()
        await keyboard.press('Enter')
        await expect(
          page.getByRole('menuitem', { name: 'Move up' }),
        ).toBeFocused()
        for (const key of keys) await keyboard.press(key)
        await keyboard.press('Enter')
        await expect(more).toBeFocused()
      }
      const down = ['ArrowDown']
      await move(down)
      expect(await inOrder()).toBe('wait end condition(|)')
      await expect(page.getByText('Now step 2 of 3.')).toBeAttached()
      await move(down)
      expect(await inOrder()).toBe('wait condition(end|)')
      await move(down)
      expect(await inOrder()).toBe('wait condition(|end)')
      await move([])
      expect(await inOrder()).toBe('wait condition(end|)')

      await more.focus()
      await keyboard.press('Enter')
      await expect(
        page.getByRole('menuitem', { name: 'Move up' }),
      ).toBeFocused()
      await keyboard.press('End')
      await keyboard.press('Enter')
      await expect(more).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^If/ })).toBeFocused()
      expect(await inOrder()).toBe('wait condition(|)')
    })

    test('10.2: the draft saves itself, says when it could not, and asks when someone else was faster', async ({
      page,
    }) => {
      const demo = await shop(page)
      const id = await openFlow(page, demo, [wait('w1')])
      const path = `/api/products/${demo.productId}/flows/${id}`
      await page.getByRole('button', { name: /^When cart_abandoned/ }).click()
      const name = page.getByLabel('Name of the flow')

      const from = Date.now()
      await name.fill('Renamed')
      await expect(
        page.getByRole('status').filter({ hasText: 'Saving…' }).first(),
      ).toBeVisible()
      await saved(page)
      expect((await readFlow(page, demo, id)).name).toBe('Renamed')
      expect(Date.now() - from).toBeLessThan(3000)

      // No connection: what was typed stays, and goes out with Try again.
      await page.route(`**${path}`, (route) =>
        route.request().method() === 'PATCH' ? route.abort() : route.continue(),
      )
      await name.fill('Renamed again')
      const failed = page.getByText(/^Not saved\. Catalyst could not/)
      await expect(failed.last()).toBeVisible()
      await check(page, 'flow not saved', size)
      await page.unroute(`**${path}`)
      await page.getByRole('button', { name: 'Try again' }).last().click()
      await saved(page)
      await expect(failed).toHaveCount(0)
      expect((await readFlow(page, demo, id)).name).toBe('Renamed again')

      // An agent or another tab saved first.
      const theirs = async (theirName: string) => {
        const done = await api(page, 'PATCH', path, { name: theirName })
        expect(done.status).toBe(200)
      }
      const stale = async (route: import('@playwright/test').Route) =>
        route.request().method() === 'GET' ? route.abort() : route.continue()
      await page.route(`**${path}`, stale)
      await theirs('Theirs')
      await name.fill('Mine')
      const keep = page.getByRole('button', { name: 'Keep mine' }).last()
      await expect(keep).toBeVisible()
      await check(page, 'flow conflict', size)
      await keep.click()
      await saved(page)
      expect((await readFlow(page, demo, id)).name).toBe('Mine')

      await theirs('Theirs again')
      await name.fill('Mine again')
      await page.unroute(`**${path}`)
      await page.getByRole('button', { name: 'Load theirs' }).last().click()
      await expect(name).toHaveValue('Theirs again')
      await saved(page)

      // With nothing typed here, theirs simply shows, and who it was.
      await theirs('Theirs once more')
      await expect(name).toHaveValue('Theirs once more', { timeout: 15_000 })
      const changed = page.getByText(/^Changed by you, .*as it is now\.$/)
      await expect(changed.last()).toBeVisible()
      await page.getByRole('button', { name: 'OK', exact: true }).last().click()
      await expect(changed).toHaveCount(0)
    })
  })
}

test('10.1, 10.3: the list, a flow that is gone, a blank one, and a message picked from the templates', async ({
  page,
}) => {
  const demo = await shop(page)
  const made = await api(
    page,
    'POST',
    `/api/products/${demo.productId}/channels`,
    {
      kind: 'whatsapp_cloud',
      name: 'Shop WhatsApp',
      config: {
        phone_number_id: phoneNumberId,
        access_token: 'EAAGtest',
        business_account_id: accountId,
      },
    },
  )
  expect(made.status).toBe(201)
  const flows = `/products/${demo.productId}/flows`

  await page.goto(`${flows}/new`)
  await page.getByRole('button', { name: /^Start blank/ }).click()
  await expect(
    page.getByText('Choose the event that starts the flow.').first(),
  ).toBeVisible()
  await check(page, 'flow blank', 'laptop')
  await page.getByLabel('When this event arrives').fill('order_shipped')
  await page.getByRole('button', { name: 'Add the first step' }).click()
  await page.getByRole('menuitem', { name: /^Message/ }).click()
  await page.getByLabel('Subject').fill('On its way')
  await page
    .getByLabel('Channel')
    .selectOption({ label: 'Shop WhatsApp (WhatsApp)' })
  await expect(page.getByText('Choose a template.').first()).toBeVisible()
  await page
    .getByLabel('Template', { exact: true })
    .selectOption('order_shipped/en_US')
  await expect(page.getByText('Choose a template.')).toHaveCount(0)
  await saved(page)
  await check(page, 'flow template', 'laptop')

  await page.goto(flows)
  await expect(
    page.getByRole('heading', { name: 'New flow', exact: true }),
  ).toBeVisible()
  await check(page, 'flows', 'laptop')
  await page.setViewportSize({ width: 390, height: 844 })
  await check(page, 'flows', 'phone')

  await page.goto(`${flows}/flow_none`)
  await expect(
    page.getByRole('heading', { name: 'No such flow' }),
  ).toBeVisible()
  await check(page, 'flow gone', 'phone')
})

test('10.1: a step is dragged into a condition, and leaving saves first', async ({
  page,
}) => {
  const demo = await shop(page)
  const id = await openFlow(page, demo, [
    wait('w1'),
    { id: 'c1', type: 'condition', all: [], yes: [], no: [] },
  ])
  await page
    .locator('[data-handle="w1"]')
    .dragTo(page.locator('[data-gap="c1.no/0"]'))
  await expect(
    page.locator('fieldset', { hasText: 'No' }).locator('[data-part="w1"]'),
  ).toBeVisible()
  await page.getByRole('link', { name: 'Messages' }).click()
  await expect(
    page.getByRole('heading', { name: 'Messages', exact: true }),
  ).toBeVisible()
  const [step] = (await readFlow(page, demo, id)).draft.steps
  expect(step).toMatchObject({ id: 'c1', no: [{ id: 'w1' }] })
})
