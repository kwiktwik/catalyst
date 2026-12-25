import type { Page } from '@playwright/test'
import { expect, fillLogin, logIn, test } from './helpers'
import { sendEvents, waitForStored } from './ingest'
import { agentKey, toolJson } from './mcp'
import {
  api,
  createRule,
  type LocalReceiver,
  listRules,
  productWithWebhook,
  startLocalReceiver,
  writeKey,
} from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * KWIK-2173: an agent builds over MCP and a person edits and approves on the
 * screens, in one store: what one does, the other reads.
 */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

/** Links in tool answers are for the public address; the page is on the test server. */
async function openLink(page: Page, link: unknown): Promise<void> {
  const { pathname, search } = new URL(String(link))
  await page.goto(pathname + search)
}

async function shop(page: Page) {
  const product = await productWithWebhook(page, receiver.url)
  const { productId } = product
  await sendEvents(page.request, await writeKey(page, productId), [
    {
      event: 'cart_abandoned',
      user_id: 'u_1',
      traits: { first_name: 'Asha' },
    },
  ])
  await waitForStored(page.request, productId, 1)
  return { ...product, key: await agentKey(page, productId, 'build') }
}

test('a rule made over MCP is edited on the screen, read back over MCP, and turned on by a person', async ({
  page,
}) => {
  const { productId, channelId, key } = await shop(page)
  const tool = (name: string, input = {}) => toolJson(page, key, name, input)

  const made = await tool('create_rule', {
    request_id: 'cart-1',
    name: 'Cart reminder',
    event_name: 'cart_abandoned',
    channel_id: channelId,
    message: { text: 'Hi {{ user.traits.first_name }}' },
  })
  const { rule_id } = made.rule as { rule_id: string }

  await page.goto(`/products/${productId}/rules`)
  await expect(
    page.getByRole('heading', { name: 'Cart reminder' }),
  ).toBeVisible()
  await expect(
    page.getByText('Last changed by the agent Claude Code'),
  ).toBeVisible()
  await page.getByRole('link', { name: 'Edit' }).click()
  await page
    .getByLabel('Text')
    .fill('Hello {{ user.traits.first_name }}, your cart waits')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()

  const read = (await tool('get_rule', { rule_id })).rule as {
    revision: number
  }
  expect(read).toMatchObject({
    enabled: false,
    revision: 2,
    message: { text: 'Hello {{ user.traits.first_name }}, your cart waits' },
  })

  // The agent's older copy is refused; with the new one it gets a link.
  expect(await tool('turn_on_rule', { rule_id, revision: 1 })).toMatchObject({
    error: { code: 'changed' },
  })
  const asked = await tool('turn_on_rule', { rule_id, revision: 2 })
  expect(asked.status).toBe('needs_approval')
  const approval_id = asked.approval_id

  await page.goto(`/products/${productId}/agents`)
  const waiting = page.getByRole('list', { name: 'Waiting for you' })
  await expect(waiting).toContainText(
    'Claude Code asks to turn on "Cart reminder"',
  )
  await waiting.getByRole('link', { name: 'Look' }).click()
  await expect(
    page.getByRole('heading', {
      name: 'Claude Code asks to turn on "Cart reminder"',
    }),
  ).toBeVisible()
  await expect(
    page.getByText('Starts on cart_abandoned: 1 event from 1 person in 7 days'),
  ).toBeVisible()
  await expect(page.getByText('Hello Asha, your cart waits')).toBeVisible()
  await expect(page.getByText('Expires in 23 h')).toBeVisible()
  expect((await listRules(page, productId))[0]?.enabled).toBe(false)

  await page.getByRole('button', { name: 'Turn on' }).click()
  await expect(page.getByText('The rule is on.')).toBeVisible()
  await expect(page.getByText(/^Approved by you, /)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Turn on' })).toHaveCount(0)
  expect(await tool('get_approval', { approval_id })).toMatchObject({
    status: 'done',
    result: { enabled: true },
  })

  // It is live now, so the next edit waits too, and the page says what it changes.
  const edit = await tool('update_rule', {
    rule_id,
    revision: 3,
    wait_seconds: 3600,
  })
  await openLink(page, edit.approval_url)
  const row = page
    .getByRole('table', { name: 'What changes' })
    .locator('tbody tr')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('at once')
  await expect(row).toContainText('after 1 hour')
  await page.getByRole('button', { name: 'Reject' }).click()
  await expect(page.getByText('Nothing was changed.')).toBeVisible()
  expect((await listRules(page, productId))[0]?.wait_seconds).toBe(0)
  expect(
    await tool('get_approval', { approval_id: edit.approval_id }),
  ).toMatchObject({ status: 'rejected' })

  await page.goto(`/products/${productId}/agents`)
  await expect(page.getByText('No agent waits for an approval.')).toBeVisible()
  await expect(
    page.getByRole('cell', { name: 'You, asked by the agent Claude Code' }),
  ).toBeVisible()
})

test('a request that was overtaken by an edit cannot be approved from an open page', async ({
  page,
}) => {
  const { productId, channelId, key } = await shop(page)
  const rule = await createRule(page, productId, {
    name: 'Cart reminder',
    event_name: 'cart_abandoned',
    channel_id: channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  const asked = await toolJson(page, key, 'turn_on_rule', {
    rule_id: rule.id,
    revision: 1,
  })
  await openLink(page, asked.approval_url)
  await expect(page.getByRole('button', { name: 'Turn on' })).toBeVisible()
  await api(page, 'PATCH', `/api/products/${productId}/rules/${rule.id}`, {
    message: { text: 'Other words' },
  })
  // Before the page reads it again by itself, or after: it is refused.
  await page
    .getByRole('button', { name: 'Turn on' })
    .click({ timeout: 2000 })
    .catch(() => {})
  await expect(
    page.getByText('This rule was changed after the agent asked'),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Turn on' })).toHaveCount(0)
  expect((await listRules(page, productId))[0]?.enabled).toBe(false)
})

test('a link opened without a session is there after Log in', async ({
  page,
  browser,
  baseURL,
}) => {
  const { productId, key } = await shop(page)
  const asked = await toolJson(page, key, 'delete_person', { user_id: 'u_1' })
  const me = await api<{ account: { email: string } }>(
    page,
    'GET',
    '/api/auth/me',
  )
  const context = await browser.newContext({ baseURL })
  const other = await context.newPage()
  await openLink(other, asked.approval_url)
  await fillLogin(other, me.body.account.email)
  await expect(
    other.getByRole('heading', {
      name: 'Claude Code asks to delete the person u_1',
    }),
  ).toBeVisible()

  // Log out is different: the next person starts on Products.
  await other.getByRole('button', { name: 'Log out' }).click()
  await logIn(other)
  await expect(other).toHaveURL('/products')
  expect(productId).toBeTruthy()
  await context.close()
})

test('a write key for an agent is made by the person, seen once, and limited', async ({
  page,
}) => {
  const { productId, key } = await shop(page)
  const asked = await toolJson(page, key, 'request_write_key', {
    name: 'Production server',
  })
  await openLink(page, asked.url)
  await expect(
    page.getByText('Anything holding this key can start your live rules.', {
      exact: true,
    }),
  ).toBeVisible()
  await expect(page.getByLabel('Key name')).toHaveValue('Production server')
  await expect(page.getByRole('radio', { name: /^Limited/ })).toBeChecked()
  await page.getByRole('button', { name: 'Create key' }).click()
  const shown = page.locator('code', { hasText: /^ck_/ })
  await expect(shown).toBeVisible()
  const secret = (await shown.textContent()) ?? ''

  const v1 = (method: string, path: string, data?: object) =>
    page.request.fetch(path, {
      method,
      headers: { authorization: `Bearer ${secret}` },
      data,
    })
  expect((await v1('GET', '/v1/ping')).status()).toBe(200)
  expect((await v1('DELETE', '/v1/users/u_1')).status()).toBe(403)

  await page.getByRole('link', { name: 'Done' }).click()
  await expect(
    page.getByRole('row', { name: /Production server/ }),
  ).toContainText('Limited access')
  expect(await page.content()).not.toContain(secret)
  expect(
    JSON.stringify(await toolJson(page, key, 'check_setup')),
  ).not.toContain(secret)
  expect(productId).toBeTruthy()
})

test('a channel link fills in what the agent knows, and the person types the secret', async ({
  page,
}) => {
  const { productId, key } = await shop(page)
  const connect = await toolJson(page, key, 'request_channel_connection', {
    kind: 'webhook',
    name: 'Orders two',
    config: { url: receiver.url },
  })
  await openLink(page, connect.url)
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue(
    'Orders two',
  )
  await expect(
    page.getByText('The link you opened filled in some fields.'),
  ).toBeVisible()
  await page
    .locator('input[type="password"]')
    .fill('whsec_e2e_0123456789abcdef')
  await page.getByRole('button', { name: 'Connect' }).click()
  await expect(page).toHaveURL(`/products/${productId}/channels`)
  const channels = (await toolJson(page, key, 'list_channels'))
    .channels as Record<string, unknown>[]
  const added = channels.find((channel) => channel.name === 'Orders two')
  expect(added).toMatchObject({ status: 'ok' })

  const change = await toolJson(page, key, 'request_channel_change', {
    channel_id: added?.channel_id,
    name: 'Orders three',
  })
  // Opened, and not saved: nothing changed.
  await openLink(page, change.url)
  await expect(page.getByText('Name, now Orders two')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('heading', { name: 'Orders two' })).toBeVisible()
})

test('the blocks on Channels, Rules and Home steps 2 to 5 use the build tools and end with a check', async ({
  page,
}) => {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  const key = await writeKey(page, productId)
  const block = page.getByRole('region', { name: 'Block for your agent' })
  const blockSays = async (...words: string[]) => {
    await page.getByRole('button', { name: 'Copy for agent' }).click()
    const text = (await block.textContent()) ?? ''
    const parts = ['1. Connect', '2. Task', '3. Do not', '4. Check', ...words]
    for (const part of parts) expect(text).toContain(part)
    expect(text).toContain('with Build access')
    expect(text).not.toMatch(/c[ak]_[\w-]{43}/)
  }
  const base = `/products/${productId}`
  await page.goto(`${base}/channels`)
  await blockSays('request_channel_connection', '"status": "ok"')
  await page.goto(`${base}/rules`)
  await blockSays('create_rule', '"enabled": false')

  await sendEvents(page.request, key, [{ event: 'signed_up', user_id: 'u_1' }])
  await waitForStored(page.request, productId, 1)
  await page.goto(`${base}/home`)
  await expect(page.getByText('2 of 5 done')).toBeVisible()
  await blockSays('create_rule', '"enabled": false')

  const rule = await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  await page.reload()
  await expect(page.getByText('3 of 5 done')).toBeVisible()
  await blockSays('test_rule', rule.id, '"would_send": true')
  await toolJson(page, await agentKey(page, productId, 'build'), 'test_rule', {
    rule_id: rule.id,
  })
  await page.reload()
  await expect(page.getByText('4 of 5 done')).toBeVisible()
  await blockSays('turn_on_rule', rule.id, 'get_approval')
  // A key made here can build.
  await page.getByRole('button', { name: 'Create key and copy' }).click()
  await expect(block).toContainText(/ca_[\w-]{43}/)
  await page.goto(`${base}/agents`)
  await expect(
    page
      .getByRole('table', { name: 'Connected agents' })
      .getByRole('row', { name: /Claude Code 2/ }),
  ).toContainText('Build')
})

for (const { name: size, width, height } of sizes) {
  test.describe(`a flow by an agent, ${size}`, () => {
    test.use({ viewport: { width, height }, actionTimeout: 10_000 })

    test('the page for removing a channel names the flow that stops', async ({
      page,
    }) => {
      const { productId, channelId, key } = await shop(page)
      const flows = `/api/products/${productId}/flows`
      const made = await api<{ flow: { id: string } }>(page, 'POST', flows, {
        name: 'Cart reminder',
        draft: {
          trigger: { event: 'cart_abandoned' },
          steps: [
            {
              id: 'm1',
              type: 'message',
              channel_id: channelId,
              message: { text: 'Hi' },
            },
          ],
        },
      })
      const flow = `${flows}/${made.body.flow.id}`
      expect((await api(page, 'POST', `${flow}/publish`, {})).status).toBe(200)
      const removal = await toolJson(page, key, 'remove_channel', {
        channel_id: channelId,
        revision: 1,
      })
      await openLink(page, removal.approval_url)
      await expect(
        page.getByText(/^1 flow stops sending through it.*: Cart reminder\.$/),
      ).toBeVisible()
      await check(page, 'approve removing a channel', size)
    })

    test('13.2, 13.4: the builder follows the agent and keeps an unsaved edit; a person reads the changes and turns it on', async ({
      page,
    }) => {
      const { productId, channelId, key } = await shop(page)
      const tool = (name: string, input = {}) =>
        toolJson(page, key, name, input)
      const definition = (hours: number, text: string) => ({
        trigger: { event: 'cart_abandoned', conditions: [] },
        entry: 'once_at_a_time',
        exit_events: ['order_paid'],
        steps: [
          { id: 'w1', type: 'wait', seconds: hours * 3600 },
          {
            id: 'm1',
            type: 'message',
            channel_id: channelId,
            message: { text },
          },
          {
            id: 'c1',
            type: 'condition',
            all: [{ event: 'cart_opened', op: 'happened' }],
            yes: [{ id: 'e1', type: 'end' }],
            no: [
              {
                id: 'm2',
                type: 'message',
                channel_id: channelId,
                message: { text: 'Last call, {{ user.traits.first_name }}' },
              },
            ],
          },
        ],
      })
      const revisionOf = (answer: Record<string, unknown>) =>
        (answer.flow as { revision: number }).revision
      const made = await tool('create_flow', {
        request_id: 'cart-1',
        name: 'Cart reminder',
        definition: definition(1, 'Hi {{ user.traits.first_name }}'),
      })
      const { flow_id } = made.flow as { flow_id: string }
      const builder = `/products/${productId}/flows/${flow_id}`

      // Open and nothing typed: the agent's draft comes in by itself.
      await page.goto(builder)
      await expect(
        page.getByRole('button', { name: /^Wait 1 hour/ }),
      ).toBeVisible()
      const second = await tool('update_flow', {
        flow_id,
        revision: 1,
        definition: definition(2, 'Hi {{ user.traits.first_name }}'),
      })
      await expect(
        page.getByRole('button', { name: /^Wait 2 hours/ }),
      ).toBeVisible({ timeout: 15_000 })
      await expect(
        page.getByText(/^Changed by the agent Claude Code, .*as it is now\.$/),
      ).toBeVisible()
      await check(page, 'flow changed by an agent', size)
      await page.getByRole('button', { name: 'OK', exact: true }).click()

      // Typed and not saved yet when the agent saves: the person's words stay.
      const path = `/api/products/${productId}/flows/${flow_id}`
      await page.route(`**${path}`, (route) => route.abort())
      await page
        .getByRole('button', { name: /^When cart_abandoned arrives/ })
        .click()
      const name = page.getByLabel('Name of the flow')
      await name.fill('My words')
      await expect(page.getByText(/^Not saved\. Catalyst/).last()).toBeVisible()
      const third = await tool('update_flow', {
        flow_id,
        revision: revisionOf(second),
        name: 'Agent words',
      })
      await page.unroute(`**${path}`)
      await page.getByRole('button', { name: 'Try again' }).last().click()
      await expect(
        page
          .getByText(/^Not saved\. The agent Claude Code changed this flow/)
          .last(),
      ).toBeVisible()
      await expect(name).toHaveValue('My words')
      await page.getByRole('button', { name: 'Load theirs' }).last().click()
      await expect(name).toHaveValue('Agent words')

      const asked = await tool('publish_flow', {
        flow_id,
        revision: revisionOf(third),
      })
      expect(asked.status).toBe('needs_approval')
      await openLink(page, asked.approval_url)
      await expect(
        page.getByRole('heading', {
          name: 'Claude Code asks to turn on the flow "Agent words"',
        }),
      ).toBeVisible()
      await expect(
        page.getByText(
          'Starts on cart_abandoned: 1 event from 1 person in 7 days',
        ),
      ).toBeVisible()
      await expect(
        page.getByText('Sends up to 2 webhook messages per person.'),
      ).toBeVisible()
      await expect(page.getByText('Hi Asha')).toBeVisible()
      await expect(page.getByText('Last call, Asha')).toBeVisible()
      await expect(page.getByText('Expires in 23 h')).toBeVisible()
      await check(page, 'approve a flow', size)
      await page.getByRole('button', { name: 'Turn on' }).click()
      await expect(page.getByText(/^The flow is on/)).toBeVisible()
      await page.getByRole('link', { name: 'Open the flow' }).click()
      await expect(page).toHaveURL(builder)

      // On now: a change waits for a yes, and the page says what is different.
      const live = await tool('get_flow', { flow_id })
      const fourth = await tool('update_flow', {
        flow_id,
        revision: revisionOf(live),
        definition: definition(2, 'Hello {{ user.traits.first_name }}'),
      })
      const again = await tool('publish_flow', {
        flow_id,
        revision: revisionOf(fourth),
      })
      await openLink(page, again.approval_url)
      const row = page
        .getByRole('table', { name: 'What changes' })
        .locator('tbody tr')
      await expect(row).toHaveCount(1)
      await expect(row).toContainText('Step 2, Text')
      await expect(row).toContainText('Hello {{ user.traits.first_name }}')
      await check(page, 'approve changes to a flow', size)
      await page.getByRole('button', { name: 'Reject' }).click()
      await expect(page.getByText('Nothing was changed.')).toBeVisible()
      expect(await tool('get_flow', { flow_id })).toMatchObject({
        flow: { status: 'on', live_version: 1, unpublished_changes: true },
      })

      const gone = await tool('delete_flow', {
        flow_id,
        revision: revisionOf(fourth),
      })
      await openLink(page, gone.approval_url)
      await expect(
        page.getByText('A deleted flow does not come back.'),
      ).toBeVisible()
      await check(page, 'approve deleting a flow', size)
      await page.getByRole('button', { name: 'Delete flow' }).click()
      await expect(page.getByText('The flow is deleted.')).toBeVisible()
    })
  })
}
