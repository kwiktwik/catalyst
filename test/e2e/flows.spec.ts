import type { Page } from '@playwright/test'
import { accountId, phoneNumberId } from '../fixtures/whatsapp-templates'
import { chooseMore, createProduct, expect, logIn, test } from './helpers'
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

// KWIK-2326: the same flow drawn on a canvas.

const lookAt = async (page: Page, look: 'List' | 'Visual') => {
  const button = page.getByRole('button', { name: look, exact: true })
  await button.click()
  await expect(button).toHaveAttribute('aria-pressed', 'true')
  const canvas = page.getByRole('group', { name: 'Flow, drawn' })
  await expect(canvas).toHaveCount(look === 'Visual' ? 1 : 0)
}

/** The steps drawn, that lie over each other. */
const overlapping = (page: Page) =>
  page.locator('.react-flow [data-part]').evaluateAll((cards) => {
    const boxes = cards.map((card) => card.getBoundingClientRect())
    return boxes.flatMap((a, index) =>
      boxes
        .slice(index + 1)
        .filter(
          (b) =>
            a.left < b.right &&
            b.left < a.right &&
            a.top < b.bottom &&
            b.top < a.bottom,
        )
        .map((b) => [a.toJSON(), b.toJSON()]),
    )
  })

for (const { name: size, width, height } of sizes) {
  const phone = size === 'phone'
  const close = async (page: Page) => {
    if (phone) await page.getByRole('button', { name: 'Close' }).click()
  }

  test.describe(`canvas, ${size}`, () => {
    test.use({ viewport: { width, height } })
    test.setTimeout(120_000)

    test('KWIK-2326: the cart reminder is built on the canvas, goes on in the list, is tested and turned on', async ({
      page,
    }) => {
      const demo = await shop(page)
      await sendEvents(page.request, demo.key, [cart('u_test')])
      await waitForStored(page.request, demo.productId, 1)
      const id = await openFlow(page, demo, [], { exit_events: ['order_paid'] })
      // The list is what a person sees first, without the library.
      const loaded: string[] = []
      page.on('request', (request) => loaded.push(request.url()))
      const library = () => loaded.filter((url) => /\/canvas[.-]/.test(url))
      await page.reload()
      await expect(
        page.getByRole('button', { name: 'List', exact: true }),
      ).toHaveAttribute('aria-pressed', 'true')
      await saved(page)
      expect(library()).toEqual([])
      await lookAt(page, 'Visual')
      expect(library()).not.toEqual([])

      const write = async (subject: string) => {
        await page.getByLabel('Subject').fill(subject)
        await page.getByLabel('HTML body').fill('<p>Hi</p>')
      }
      await expect(
        page.getByRole('button', {
          name: 'Leaves early when order_paid arrives',
        }),
      ).toBeAttached()
      await page.getByRole('button', { name: 'Add the first step' }).click()
      await page.getByRole('menuitem', { name: /^Wait/ }).click()
      await page.getByRole('button', { name: '1 hour', exact: true }).click()
      await close(page)
      await add(page, 'after step 1', 'Message')
      await write('You left something')
      await close(page)
      await add(page, 'after step 2', 'Wait')
      await close(page)
      await add(page, 'after step 3', 'Condition')
      await page.getByLabel('Condition 1 field').fill('traits.plan')
      await page.getByLabel('Condition 1 value', { exact: true }).fill('pro')
      await close(page)
      await add(page, 'at the start of Yes in step 4', 'Message')
      await write('A gift for you')
      await close(page)
      // On a phone the side of No is outside the view.
      await page.getByRole('button', { name: 'Fit to screen' }).click()
      await add(page, 'at the start of No in step 4', 'End')
      const steps = [
        /^Wait 1 hour/,
        /^Message · Shop email.*You left something/,
        /^Wait 1 day/,
        /^If traits\.plan is "pro"/,
        /^Message · Shop email.*A gift for you/,
        /^End/,
      ]
      await close(page)
      await expect(stepButtons(page)).toHaveText(steps)
      await expect(
        page.getByRole('group', { name: 'Step 5, in Yes of step 4' }),
      ).toBeAttached()
      expect(await overlapping(page)).toEqual([])
      await page.getByRole('button', { name: 'Fit to screen' }).click()
      await check(page, 'canvas built', size)

      // The list shows the same, with the same step open; an edit not saved yet comes along.
      await page
        .getByRole('button', { name: /^Message · Shop email.*A gift/ })
        .click()
      await page.getByLabel('Subject').fill('A present for you')
      await close(page)
      await lookAt(page, 'List')
      steps[4] = /^Message · Shop email.*A present for you/
      await expect(stepButtons(page)).toHaveText(steps)
      if (!phone) {
        await expect(page.getByLabel('Subject')).toHaveValue(
          'A present for you',
        )
        await expect(
          page.getByRole('button', { name: /^Message.*A present/ }),
        ).toHaveAttribute('aria-current', 'true')
      }
      await page.getByRole('button', { name: /^Wait 1 day/ }).click()
      await page.getByRole('button', { name: '1 hour', exact: true }).click()
      await close(page)
      await lookAt(page, 'Visual')
      steps[2] = /^Wait 1 hour/
      await expect(stepButtons(page)).toHaveText(steps)
      await saved(page)
      expect((await readFlow(page, demo, id)).draft.steps).toMatchObject([
        { type: 'wait', seconds: 3600 },
        { type: 'message', message: { subject: 'You left something' } },
        { type: 'wait', seconds: 3600 },
        {
          type: 'condition',
          yes: [{ message: { subject: 'A present for you' } }],
          no: [{ type: 'end' }],
        },
      ])

      // It is remembered in this browser.
      await page.reload()
      await expect(stepButtons(page)).toHaveText(steps)
      await expect(page.locator('.react-flow')).toBeVisible()

      await page.getByRole('button', { name: 'Test', exact: true }).click()
      await page.getByRole('button', { name: 'Show the path' }).click()
      await expect(page.getByText('u_test would go this way.')).toBeVisible()
      if (phone) {
        await page.getByRole('button', { name: 'See it on the steps' }).click()
      }
      await expect(page.getByText('Starts here')).toBeVisible()
      await expect(page.getByText('Would send')).toHaveCount(2)
      await expect(page.getByText('Goes to Yes')).toBeAttached()
      await expect(page.getByText('Not on this path')).toHaveCount(1)
      await page.getByRole('button', { name: 'Fit to screen' }).click()
      await check(page, 'canvas path', size)

      await page.getByRole('button', { name: 'Turn on', exact: true }).click()
      await answer(page, 'Turn on')
      await expect(page.getByText('On', { exact: true })).toBeVisible()

      // Who is where, on the same drawing.
      await sendEvents(page.request, demo.key, [cart('u_inside')])
      await expect(page.getByText('1 person inside')).toBeVisible({
        timeout: 20_000,
      })
      await page.getByRole('tab', { name: 'People' }).click()
      await expect(
        page.locator('.react-flow [data-part]').nth(1),
      ).toContainText('waiting here 1 · passed 0', { timeout: 20_000 })
      await expect(page.getByRole('button', { name: /^Add a/ })).toHaveCount(0)
      await page.getByRole('button', { name: 'Fit to screen' }).click()
      await check(page, 'canvas people', size)
    })

    test('KWIK-2326: problems and warnings stand on their step, and a step is opened, moved and removed by keyboard', async ({
      page,
    }) => {
      const demo = await shop(page)
      const id = await openFlow(page, demo, [
        email('m1', demo.channelId, 'One'),
        email('m2', demo.channelId, 'Two'),
        { id: 'w1', type: 'wait', seconds: null },
        { id: 'c1', type: 'condition', all: [], yes: [], no: [] },
      ])
      await lookAt(page, 'Visual')
      await expect(
        page
          .locator('.react-flow [data-part="m2"]')
          .getByText(/There is no wait between this message/),
      ).toBeVisible()
      await expect(
        page
          .locator('.react-flow [data-part="w1"]')
          .getByText('Enter how long to wait.'),
      ).toBeAttached()
      expect(await overlapping(page)).toEqual([])
      await page.getByRole('button', { name: 'Fit to screen' }).click()
      await check(page, 'canvas with a problem', size)
      await page.getByRole('button', { name: 'Zoom in' }).click()

      const { keyboard } = page
      const inOrder = async () => {
        await saved(page)
        const tell = (steps: FlowJson['draft']['steps']): string =>
          steps
            .map((step) =>
              step.type === 'condition'
                ? `${step.id}(${tell(step.yes as never)}|${tell(step.no as never)})`
                : step.id,
            )
            .join(' ')
        return tell((await readFlow(page, demo, id)).draft.steps)
      }
      const more = page.getByRole('button', { name: /^More for step \d, Wait/ })
      const choose = async (keys: string[]) => {
        await more.focus()
        await keyboard.press('Enter')
        await expect(
          page.getByRole('menuitem', { name: 'Move up' }),
        ).toBeFocused()
        for (const key of keys) await keyboard.press(key)
        await keyboard.press('Enter')
      }
      // Into Yes, into No, and it stays in the view with the keyboard on it.
      await choose(['ArrowDown'])
      await expect(more).toBeFocused()
      expect(await inOrder()).toBe('m1 m2 c1(w1|)')
      await choose(['ArrowDown'])
      await expect(more).toBeFocused()
      await expect(more).toBeInViewport()
      expect(await inOrder()).toBe('m1 m2 c1(|w1)')
      await expect(
        page.getByRole('group', { name: 'Step 4, in No of step 3' }),
      ).toBeAttached()

      const open = page.getByRole('button', { name: /^Wait/ })
      await open.focus()
      await keyboard.press('Enter')
      await expect(
        page.getByRole('heading', { name: 'Step 4: Wait' }),
      ).toBeVisible()
      await page.getByRole('button', { name: '1 hour', exact: true }).click()
      await keyboard.press('Escape')
      await expect(open).toBeFocused()

      await choose(['End'])
      await expect(more).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^If/ })).toBeFocused()
      expect(await inOrder()).toBe('m1 m2 c1(|)')

      const plus = page.getByRole('button', {
        name: 'Add a step after step 1',
        exact: true,
      })
      await plus.focus()
      await expect(plus).toBeInViewport()
      await keyboard.press('Enter')
      await expect(
        page.getByRole('menuitem', { name: 'Message' }),
      ).toBeFocused()
      await keyboard.press('End')
      await keyboard.press('Enter')
      await expect(
        page.getByRole('heading', { name: 'Step 2: End' }),
      ).toBeVisible()
      expect(await inOrder()).toMatch(/^m1 end_\w+ m2 c1\(\|\)$/)
    })
  })
}

test('KWIK-2326: the largest flow is readable on the canvas, a step is dragged into a condition, and a step that a link names is in the view', async ({
  page,
}) => {
  test.setTimeout(60_000)
  const demo = await shop(page)
  const deep = (level: number, id: string): object => ({
    id,
    type: 'condition',
    all: [{ path: 'traits.plan', op: 'eq', value: 'pro' }],
    yes: level === 3 ? [wait(`${id}y`)] : [deep(level + 1, `${id}y`)],
    no: level === 3 ? [wait(`${id}n`)] : [deep(level + 1, `${id}n`)],
  })
  const id = await openFlow(page, demo, [
    wait('a'),
    wait('b'),
    deep(1, 'c'),
    wait('x'),
    wait('y'),
    email('z', demo.channelId, 'Last'),
  ])
  await lookAt(page, 'Visual')
  await expect(stepButtons(page)).toHaveCount(20)
  expect(await overlapping(page)).toEqual([])
  // Never smaller than 70%, until the person asks for all of it.
  const card = page.locator('.react-flow [data-part="a"]')
  expect((await card.boundingBox())?.width).toBeGreaterThanOrEqual(280 * 0.7)
  await page.getByRole('button', { name: 'Fit to screen' }).click()
  await expect(page.locator('.react-flow [data-part="z"]')).toBeInViewport()
  await check(page, 'canvas largest', 'laptop')

  // A drag to the wrong place would leave it where it was.
  await page
    .locator('[data-handle="b"]')
    .dragTo(page.locator('[data-gap="c.no/0"]'))
  await expect(
    page.getByRole('group', { name: /^Step \d+, in No of step 2$/ }).first(),
  ).toBeAttached()
  await saved(page)
  const { steps } = (await readFlow(page, demo, id)).draft
  expect(steps.map((step) => step.id)).toEqual(['a', 'c', 'x', 'y', 'z'])
  expect(steps[1]).toMatchObject({ no: [{ id: 'b' }, { id: 'cn' }] })

  await page.goto(`/products/${demo.productId}/flows/${id}?step=z`)
  await expect(page.getByRole('button', { name: /^Message/ })).toBeInViewport({
    ratio: 0.99,
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await check(page, 'canvas largest', 'phone')
})

test('KWIK-2545: the time before someone can enter again is saved, refused outside its limits, and off when empty', async ({
  page,
}) => {
  const made = await shop(page)
  const id = await openFlow(page, made, [email('m', made.channelId, 'Hi')])
  const seconds = async () =>
    ((await readFlow(page, made, id)).draft as { no_reentry_seconds?: number })
      .no_reentry_seconds
  const amount = page.getByLabel(/^Not again for \(optional\)/)
  await page.getByLabel('Not again for, unit').selectOption('days')
  await amount.fill('2')
  await expect.poll(seconds).toBe(2 * 86_400)
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'flow not again for', name)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await amount.fill('31')
  await expect(
    page.getByRole('alert').filter({ hasText: 'The time before someone can' }),
  ).toBeVisible()
  await amount.fill('')
  await expect.poll(seconds).toBeUndefined()
})

test('KWIK-2550: a holdout and a goal are saved, refused outside their limits, and People counts both sides', async ({
  page,
}) => {
  const made = await shop(page)
  const id = await openFlow(page, made, [email('m', made.channelId, 'Hi')])
  const stored = async () => (await readFlow(page, made, id)).draft
  const percent = page.getByLabel(/^Hold out, percent/)
  await percent.fill('60')
  await expect(
    page.getByRole('alert').filter({ hasText: 'Hold out a whole number' }),
  ).toBeVisible()
  await percent.fill('50')
  await page.getByLabel(/^Goal/).fill('order_paid')
  await page.getByLabel(/^Days to do it/).fill('3')
  await expect.poll(stored).toMatchObject({
    holdout_percent: 50,
    goal: { event: 'order_paid', days: 3 },
  })
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'flow holdout', name)
  }
  await page.setViewportSize({ width: 1280, height: 800 })

  const live = await api(
    page,
    'POST',
    `/api/products/${made.productId}/flows/${id}/publish`,
    {},
  )
  expect(live.status).toBe(200)
  // Enough people that both sides have some.
  const people = Array.from({ length: 24 }, (_, i) => `u_${i}`)
  await sendEvents(
    page.request,
    made.key,
    people.map((id) => cart(id)),
  )
  await waitForStored(page.request, made.productId, people.length)
  const counts = async () => {
    const { body } = await api<{ entered: number; held_out: number }>(
      page,
      'GET',
      `/api/products/${made.productId}/flows/${id}/people`,
    )
    return body
  }
  await expect
    .poll(async () => {
      const { entered, held_out } = await counts()
      return entered + held_out
    })
    .toBe(people.length)
  const { entered, held_out } = await counts()
  expect(held_out).toBeGreaterThan(0)
  expect(entered).toBeGreaterThan(0)
  await page.goto(`/products/${made.productId}/flows/${id}?view=people`)
  await expect(
    page.getByText(`came in ${entered} · held out ${held_out}`),
  ).toBeVisible()
  const goal = page.getByRole('region', { name: 'Goal' })
  await expect(goal).toContainText('Goal: order_paid within 3 days')
  await expect(goal).toContainText(`Entered: 0 of ${entered} did it`)
  await expect(goal).toContainText(`Held out: 0 of ${held_out} did it`)
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'flow people goal', name)
  }

  // Off again when empty.
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/products/${made.productId}/flows/${id}`)
  await percent.fill('')
  await expect
    .poll(async () => 'holdout_percent' in (await stored()))
    .toBe(false)
})

test('KWIK-2504: allowed hours on a message and a flow left out of the cap are saved, and Test says both', async ({
  page,
}) => {
  const made = await shop(page)
  await sendEvents(page.request, made.key, [cart('u_1')])
  await waitForStored(page.request, made.productId, 1)
  const id = await openFlow(page, made, [email('m', made.channelId, 'Hi')])
  await page.getByLabel(/^Leave this flow out of the message cap/).check()
  await expect
    .poll(async () => (await readFlow(page, made, id)).draft)
    .toMatchObject({ not_counted: true })

  await page.goto(`/products/${made.productId}/flows/${id}?step=m`)
  await page.getByLabel(/^Only send at certain hours/).check()
  // Two hours that begin three hours from now, so Test says it would wait.
  const at = (hours: number) =>
    new Date(Date.now() + hours * 3_600_000).toISOString().slice(11, 16)
  const send_hours = {
    from: at(3),
    to: at(5),
    time_zone: 'UTC',
    time_zone_trait: 'traits.time_zone',
  }
  await page.getByLabel('From', { exact: true }).fill(send_hours.from)
  await page.getByLabel('Until', { exact: true }).fill(send_hours.to)
  await page.getByLabel('Time zone', { exact: true }).selectOption('UTC')
  await page.getByLabel(/^Trait with the person's own/).fill('traits.time_zone')
  await expect
    .poll(async () => (await readFlow(page, made, id)).draft.steps[0])
    .toMatchObject({ send_hours })
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'flow allowed hours', name)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/products/${made.productId}/flows/${id}?step=:test`)
  await page.getByRole('button', { name: 'Show the path' }).click()
  await expect(page.getByText(/Would wait for its hours/).first()).toBeVisible()
  await check(page, 'flow test held', 'laptop')
})

test('KWIK-2553: a second email provider is connected, and a message moved to it and back keeps its subject and text', async ({
  page,
}) => {
  const made = await shop(page)
  await page.goto(`/products/${made.productId}/channels/new`)
  await page.getByRole('link', { name: /^Cloudflare Email/ }).click()
  await expect(
    page.getByRole('heading', { name: 'Connect Cloudflare Email' }),
  ).toBeVisible()
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'connect cloudflare email', name)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByLabel('Name', { exact: true }).fill('Second email')
  await page
    .getByRole('textbox', { name: 'Account ID' })
    .fill('0123456789abcdef0123456789abcdef')
  await page
    .locator('input[name="config.api_token"]')
    .fill('cfat_test_0000000000000000')
  await page.getByLabel('From', { exact: true }).fill('shop@mail.example.com')
  await page.getByRole('button', { name: 'Connect' }).click()
  await expect(page.getByText('Second email')).toBeVisible()
  await chooseMore(page, 'Second email', 'Delivery updates')
  await expect(page.getByText(/create a Worker with this code/)).toBeVisible()
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'cloudflare email delivery updates', name)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  const { body } = await api<{ channels: { id: string; name: string }[] }>(
    page,
    'GET',
    `/api/products/${made.productId}/channels`,
  )
  const second = body.channels.find((one) => one.name === 'Second email')?.id
  if (!second) throw new Error('the channel is not in the list')

  // A step of a flow. What is typed and not saved yet goes along too.
  const channel = page.locator('#field-channel_id')
  const id = await openFlow(page, made, [email('m', made.channelId, 'Hi')])
  await page.goto(`/products/${made.productId}/flows/${id}?step=m`)
  await page.getByLabel('Subject').fill('Your cart')
  const step = async () => (await readFlow(page, made, id)).draft.steps[0]
  const message = { subject: 'Your cart', html: '<p>Hi</p>' }
  for (const channel_id of [second, made.channelId]) {
    await channel.selectOption(channel_id)
    await expect(page.getByLabel('Subject')).toHaveValue('Your cart')
    await expect.poll(step).toMatchObject({ channel_id, message })
  }

  // A rule.
  const { body: created } = await api<{ rule: { id: string } }>(
    page,
    'POST',
    `/api/products/${made.productId}/rules`,
    {
      name: 'Receipt',
      event_name: 'order_paid',
      channel_id: made.channelId,
      message: { subject: 'Hi', html: '<p>Hi</p>' },
    },
  )
  const ruleId = created.rule.id
  const rule = async () =>
    (
      await api<{ rules: Record<string, unknown>[] }>(
        page,
        'GET',
        `/api/products/${made.productId}/rules`,
      )
    ).body.rules.find((one) => one.id === ruleId)
  await page.goto(`/products/${made.productId}/rules/${ruleId}`)
  await page.getByLabel('Subject').fill('Your cart')
  for (const channel_id of [second, made.channelId]) {
    await channel.selectOption(channel_id)
    await expect(page.getByLabel('Subject')).toHaveValue('Your cart')
    await page.getByRole('button', { name: /^Save/ }).first().click()
    await expect.poll(rule).toMatchObject({ channel_id, message })
  }
})
