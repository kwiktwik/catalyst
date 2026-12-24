import type { Page } from '@playwright/test'
import { createProduct, expect, logIn, test } from './helpers'

/** KWIK-2171 5.3 and 5.9: a person connects an agent, sees it call, and revokes it; the block is where the issue says. */

const agentKey = /ca_[A-Za-z0-9_-]{43}/

function block(page: Page) {
  return page.getByRole('region', { name: 'Block for your agent' })
}

/** One tool call with the key from the block, as the agent makes it. */
async function callTool(page: Page, key: string, name: string, input = {}) {
  const response = await page.request.post('/mcp', {
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: input },
    },
  })
  return { status: response.status(), text: await response.text() }
}

test('Agents: a key is made only on request, works, shows when it was used, and stops when revoked', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Agentic shop')
  await page.getByRole('link', { name: 'Agents' }).click()
  await expect(page.getByText('No agent has a key yet.')).toBeVisible()
  await expect(
    page.getByText('User ids and any other personal data'),
  ).toBeVisible()

  // Four parts, no secret, and this product's own id.
  const before = (await block(page).textContent()) ?? ''
  for (const part of ['1. Connect', '2. Task', '3. Do not', '4. Check']) {
    expect(before).toContain(part)
  }
  expect(before).toContain('YOUR_AGENT_KEY')
  expect(before).toContain(productId)
  expect(before).not.toMatch(agentKey)

  const origin = new URL(page.url()).origin
  for (const [tab, line] of [
    ['Claude Code', `claude mcp add --transport http catalyst ${origin}/mcp`],
    ['Codex', `codex mcp add catalyst --url ${origin}/mcp`],
    ['Cursor', '~/.cursor/mcp.json'],
    ['Other', 'Transport: Streamable HTTP'],
  ] as const) {
    await page.getByRole('tab', { name: tab }).click()
    await expect(block(page)).toContainText(line)
  }
  // The arrow keys move between the tabs, and the choice is remembered.
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Claude Code' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.reload()
  await expect(page.getByRole('tab', { name: 'Codex' })).toHaveAttribute(
    'aria-selected',
    'true',
  )

  await page.getByRole('button', { name: 'Create key and copy' }).click()
  await expect(block(page)).toContainText(agentKey)
  const key = agentKey.exec((await block(page).textContent()) ?? '')?.[0] ?? ''
  // The secret is in the block of every client now, and nowhere after a reload.
  await page.getByRole('tab', { name: 'Cursor' }).click()
  await expect(block(page)).toContainText(key)
  // "Recent changes" below it names the key too.
  const row = page
    .getByRole('table', { name: 'Connected agents' })
    .getByRole('row', { name: /Codex/ })
  await expect(row).toContainText('Not yet')

  const answer = await callTool(page, key, 'check_setup')
  expect(answer.status).toBe(200)
  expect(answer.text).toContain(productId)
  await expect(row).not.toContainText('Not yet', { timeout: 15_000 })
  await page.reload()
  await expect(page.getByText(`ca_…${key.slice(-4)}`)).toBeVisible()
  expect(await page.content()).not.toContain(key)

  await page.getByRole('button', { name: 'Revoke' }).click()
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Revoke' })
    .click()
  await expect(page.getByText('Revoked', { exact: true })).toBeVisible()
  expect((await callTool(page, key, 'check_setup')).status).toBe(401)
})

test('The block is on Home, an open event and a person, each with its own task', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Agentic shop')

  await page.getByRole('button', { name: 'Create key & copy prompt' }).click()
  const prompt = page.getByRole('region', { name: 'Prompt for your agent' })
  await expect(prompt).toContainText(agentKey)
  await expect(prompt).toContainText(/Write key: ck_[A-Za-z0-9_-]{43}/)
  await expect(prompt).toContainText('"app_connected": true')

  const text = (await prompt.textContent()) ?? ''
  const writeKey = /Write key: (ck_[\w-]{43})/.exec(text)?.[1]
  const sent = await page.request.post('/v1/track', {
    headers: { authorization: `Bearer ${writeKey}` },
    data: { event: 'signed_up', user_id: 'u_1', event_id: 'signed_up:u_1' },
  })
  expect(sent.status()).toBe(202)

  await page.goto(`/products/${productId}/events`)
  await page
    .getByRole('button', { name: 'signed_up' })
    .click({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Copy for agent' }).click()
  await expect(block(page)).toContainText(
    'explain with {"id": "signed_up:u_1"}',
  )
  // Closing the block keeps the key in it.
  await page.getByRole('button', { name: 'Create key and copy' }).click()
  await expect(block(page)).toContainText(agentKey)
  await page.getByRole('button', { name: 'Hide the block' }).click()
  await expect(block(page)).toBeHidden()
  await page.getByRole('button', { name: 'Copy for agent' }).click()
  await expect(block(page)).toContainText(agentKey)

  await page.goto(`/products/${productId}/people/u_1`)
  await page.getByRole('button', { name: 'Copy for agent' }).click()
  await expect(block(page)).toContainText('get_person with {"user_id": "u_1"}')
})
