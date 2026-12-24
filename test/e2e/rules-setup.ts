import { spawnSync } from 'node:child_process'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { createProduct, expect, logIn } from './helpers'

/**
 * Shared by `rules.spec.ts` and `messages.spec.ts`. Both run on the dev
 * server of `channels-worker.ts` (port 5175), whose Worker routes
 * `https://r-<port>.catalyst.test/...` to a receiver the spec starts here.
 */

export type Arrived = { headers: IncomingMessage['headers']; body: string }

export type LocalReceiver = {
  url: string
  arrived: Arrived[]
  /** The status the receiver answers from now on (200 to start; the webhook kind connects only to a 2xx). */
  answer: number
  close(): Promise<void>
}

/** A local HTTP receiver that answers 200, or the status a spec sets, and keeps every request. */
export async function startLocalReceiver(): Promise<LocalReceiver> {
  const arrived: Arrived[] = []
  let receiver: LocalReceiver | undefined
  const server: Server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      arrived.push({ headers: request.headers, body })
      const status = receiver?.answer ?? 200
      response.writeHead(status, { 'content-type': 'text/plain' })
      response.end(status === 200 ? 'ok' : `answer ${status}`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  receiver = {
    url: `https://r-${port}.catalyst.test/hook`,
    arrived,
    answer: 200,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
  return receiver
}

/** The dashboard API with the page's session, as the screens call it. */
export async function api<T>(
  page: Page,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  data?: unknown,
): Promise<{ status: number; body: T }> {
  const origin = new URL(page.url()).origin
  const response = await page.request.fetch(path, {
    method,
    headers: method === 'GET' ? {} : { origin },
    data,
  })
  return { status: response.status(), body: (await response.json()) as T }
}

export type Product = { productId: string; channelId: string }

/** Signs up, creates a product and connects the webhook kind to `receiverUrl`. */
export async function productWithWebhook(
  page: Page,
  receiverUrl: string,
  channelName = 'Orders hook',
): Promise<Product> {
  await logIn(page)
  const productId = await createProduct(page, 'Demo shop')
  const connected = await api<{ channel: { id: string } }>(
    page,
    'POST',
    `/api/products/${productId}/channels`,
    {
      kind: 'webhook',
      name: channelName,
      config: { url: receiverUrl, secret: 'whsec_e2e_0123456789abcdef' },
    },
  )
  expect(connected.status).toBe(201)
  return { productId, channelId: connected.body.channel.id }
}

export async function writeKey(page: Page, productId: string) {
  const created = await api<{ secret: string }>(
    page,
    'POST',
    `/api/products/${productId}/keys`,
    { name: 'Server' },
  )
  expect(created.status).toBe(201)
  return created.body.secret
}

/** From the list, the way to a rule: "New" makes a flow, and offers the rule for a single message. */
export async function newRule(page: Page) {
  await page.getByRole('link', { name: 'New flow' }).click()
  await page.getByRole('link', { name: 'Create a rule' }).click()
}

export type RuleJson = {
  id: string
  name: string
  event_name: string
  channel_id: string
  enabled: boolean
  conditions: unknown[]
  message: Record<string, unknown>
  wait_seconds: number
  unless_event: string | null
}

export async function listRules(page: Page, productId: string) {
  const listed = await api<{ rules: RuleJson[] }>(
    page,
    'GET',
    `/api/products/${productId}/rules`,
  )
  expect(listed.status).toBe(200)
  return listed.body.rules
}

export async function createRule(
  page: Page,
  productId: string,
  body: Record<string, unknown>,
) {
  const created = await api<{ rule: RuleJson }>(
    page,
    'POST',
    `/api/products/${productId}/rules`,
    body,
  )
  expect(created.status).toBe(201)
  return created.body.rule
}

/** One SQL statement on the D1 state of a dev server (port 5175 unless told), the way an operator would run it. */
export function d1(
  sql: string,
  state = '.wrangler/e2e-channels',
): Array<Record<string, unknown>> {
  const args = ['exec', 'wrangler', 'd1', 'execute', 'catalyst', '--local']
  args.push('--persist-to', state, '--json', '--command', sql)
  const run = () => spawnSync('pnpm', args, { encoding: 'utf8' })
  let ran = run()
  // The dev server was writing: nothing was done, so once more is the same.
  for (
    let again = 0;
    again < 4 && ran.stdout.includes('SQLITE_BUSY');
    again++
  ) {
    ran = run()
  }
  // The reason is in the output.
  if (ran.status !== 0) throw new Error(`d1: ${ran.stdout}${ran.stderr}`)
  const parsed = JSON.parse(ran.stdout) as Array<{
    results: Array<Record<string, unknown>>
  }>
  return parsed[0]?.results ?? []
}

/** A SQL string literal. */
export function q(value: string | number | null): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') return String(value)
  return `'${value.replaceAll("'", "''")}'`
}
