/// <reference lib="dom" />
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { createProduct, expect, fillLogin, logIn, test } from './helpers'
import { callTool } from './mcp'
import { check, sizes } from './screen-check'

/** KWIK-2180: the dev server on port 5177 has the KV binding, so agents sign in with the browser. */

test.use({ actionTimeout: 10_000 })

/** The agent's own page on this computer, where the browser ends. */
let agent: Server
let callback: string

test.beforeAll(async () => {
  agent = createServer((request, response) => {
    response.setHeader('content-type', 'text/html')
    if (request.url?.startsWith('/frame?')) {
      const { searchParams } = new URL(request.url, 'http://localhost')
      const src = (searchParams.get('src') ?? '').replaceAll('&', '&amp;')
      response.end(`<iframe src="${src}"></iframe>`)
      return
    }
    response.end('<h1>Back at the agent</h1>')
  })
  await new Promise<void>((done) => agent.listen(0, 'localhost', done))
  callback = `http://localhost:${(agent.address() as AddressInfo).port}/callback`
})

test.afterAll(() => {
  agent.close()
})

const secret = /c[ak]_[A-Za-z0-9_-]{43}/

function block(page: Page) {
  return page.getByRole('region', { name: 'Block for your agent' })
}

/** What an agent does with the address of `/mcp` alone. */
async function startSignIn(page: Page, origin: string) {
  const refused = await page.request.post('/mcp', { data: {} })
  expect(refused.status()).toBe(401)
  const resource = /resource_metadata="([^"]+)"/.exec(
    refused.headers()['www-authenticate'] ?? '',
  )?.[1]
  const { authorization_servers: servers } = await (
    await page.request.get(resource ?? '')
  ).json()
  expect(servers).toEqual([origin])
  const server = await (
    await page.request.get('/.well-known/oauth-authorization-server')
  ).json()
  const client = await page.request.post(server.registration_endpoint, {
    data: {
      client_name: 'Claude Code (catalyst)',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    },
  })
  expect(client.status()).toBe(201)
  const { client_id } = await client.json()
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: callback,
    state: 's1',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${origin}/mcp`,
  })
  return {
    url: `${server.authorization_endpoint}?${query}`,
    async tokenFrom(back: string): Promise<string> {
      const response = await page.request.post(server.token_endpoint, {
        form: {
          grant_type: 'authorization_code',
          client_id,
          code: new URL(back).searchParams.get('code') ?? '',
          code_verifier: verifier,
          redirect_uri: callback,
        },
      })
      expect(response.status()).toBe(200)
      return (await response.json()).access_token
    },
  }
}

for (const { name: size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } })

    test('An agent with the address alone opens Catalyst, a person logs in and allows it, and revokes it', async ({
      page,
      baseURL,
    }) => {
      const origin = baseURL ?? ''
      const email = await logIn(page)
      const productId = await createProduct(page, 'Tea shop')
      await createProduct(page, 'Another shop')
      await page.getByRole('button', { name: 'Log out' }).click()
      await expect(page.getByLabel('Email')).toBeVisible()

      const { url, tokenFrom } = await startSignIn(page, origin)
      await page.goto(url)
      await expect(page).toHaveURL(/\/login\?next=/)
      await fillLogin(page, email)
      await expect(
        page.getByRole('heading', {
          name: 'Connect Claude Code (catalyst) to Catalyst?',
        }),
      ).toBeVisible()
      await expect(page.getByText('Access is sent to localhost')).toBeVisible()
      await check(page, 'sign-in', size)

      // Nothing is chosen for the person, and the browser asks for both.
      await page.getByRole('button', { name: 'Allow' }).click()
      await expect(page).toHaveURL(/\/oauth\/authorize/)
      await page.getByLabel('Product').selectOption({ label: 'Tea shop' })
      await page.getByRole('radio', { name: /^Build/ }).check()
      await page.getByRole('button', { name: 'Allow' }).click()
      await expect(
        page.getByRole('heading', { name: 'Back at the agent' }),
      ).toBeVisible()

      const token = await tokenFrom(page.url())
      const answer = await callTool(page, token, 'check_setup')
      expect(answer.status).toBe(200)
      expect(answer.text).toContain(productId)

      await page.goto(`/products/${productId}/agents`)
      const agents = page.getByRole('table', { name: 'Connected agents' })
      await expect(agents).toContainText('Claude Code (catalyst)')
      await expect(agents).toContainText('Signed in with the browser')
      await expect(page.getByText('1 of 10 active')).toBeVisible()
      await check(page, 'agents-signed-in', size)
      await agents.getByRole('button', { name: 'Revoke' }).click()
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Revoke' })
        .click()
      await expect(page.getByText('Revoked', { exact: true })).toBeVisible()
      expect((await callTool(page, token, 'check_setup')).status).toBe(401)

      // The way back after Log in was for that one time.
      await page.getByRole('button', { name: 'Log out' }).click()
      await fillLogin(page, email)
      await expect(page).toHaveURL(/\/products$/)
    })
  })
}

test('Cancel goes back to the agent with no access, and no other site can frame the page', async ({
  page,
  baseURL,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Tea shop')
  const { url } = await startSignIn(page, baseURL ?? '')

  await page.goto(
    `${new URL(callback).origin}/frame?src=${encodeURIComponent(url)}`,
  )
  await expect(
    page.frameLocator('iframe').getByRole('button', { name: 'Allow' }),
  ).toHaveCount(0)

  await page.goto(url)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(
    page.getByRole('heading', { name: 'Back at the agent' }),
  ).toBeVisible()
  expect(new URL(page.url()).searchParams.get('error')).toBe('access_denied')
  await page.goto(`/products/${productId}/agents`)
  await expect(page.getByText('No agent is connected yet.')).toBeVisible()
})

test('/login leads on to the sign-in page only', async ({ page, baseURL }) => {
  for (const next of [
    'https://evil.example.com/oauth/authorize?x=1',
    '//evil.example.com/oauth/authorize?x=1',
    '/oauth/authorize/../../settings?x=1',
  ]) {
    await page.goto(`/login?next=${encodeURIComponent(next)}`)
    await fillLogin(page, `${randomBytes(8).toString('hex')}@example.com`)
    await expect(page).toHaveURL(`${baseURL}/products`)
    await page.getByRole('button', { name: 'Log out' }).click()
  }
})

test('14.6: the blocks hold the address and no secret, and a key is still there to choose', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Tea shop')
  const origin = new URL(page.url()).origin

  // Home: the write key of the app's server, and none for the agent.
  await page.getByRole('button', { name: 'Create key & copy prompt' }).click()
  const prompt = page.getByRole('region', { name: 'Prompt for your agent' })
  await expect(prompt).toContainText(/Write key: ck_[A-Za-z0-9_-]{43}/)
  await expect(prompt).not.toContainText('ca_')
  await expect(prompt).not.toContainText('YOUR_AGENT_KEY')
  await expect(prompt).toContainText('claude mcp login catalyst')

  await page.getByRole('link', { name: 'Agents' }).click()
  for (const [tab, line] of [
    [
      'Claude Code',
      `claude mcp add --transport http catalyst ${origin}/mcp\nThen ask me`,
    ],
    ['Codex', `codex mcp add catalyst --url ${origin}/mcp\nIt opens`],
    ['Cursor', `"url": "${origin}/mcp"`],
    ['Other', 'Authentication: OAuth'],
  ] as const) {
    await page.getByRole('tab', { name: tab }).click()
    const text = (await block(page).textContent()) ?? ''
    expect(text).toContain(line)
    expect(text).toContain(productId)
    expect(text).not.toMatch(secret)
    expect(text).not.toMatch(/YOUR_AGENT_KEY|Bearer|headers/)
  }

  await page.getByRole('button', { name: 'Use a key instead' }).click()
  await expect(block(page)).toContainText('YOUR_AGENT_KEY')
  await page.getByRole('button', { name: 'Create key and copy' }).click()
  await expect(block(page)).toContainText(secret)
  const key = secret.exec((await block(page).textContent()) ?? '')?.[0] ?? ''
  expect((await callTool(page, key, 'check_setup')).status).toBe(200)
})
