import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { test as base, expect, type Page } from '@playwright/test'

/**
 * Every test calls from its own IP. `AUTH_LIMITER` allows 10 signups or logins
 * a minute per IP, and the specs together make more than that.
 */
export const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use) => {
    const [a, b, c] = randomBytes(3)
    await use({ ...extraHTTPHeaders, 'cf-connecting-ip': `10.${a}.${b}.${c}` })
  },
})

export { expect }

export const password = 'correct horse battery'

export function newEmail(): string {
  return `${randomUUID()}@example.com`
}

/** Rows in the local D1 `accounts` table with this email, read the way an operator would. */
export function countAccounts(email: string): number {
  const sql = `SELECT count(*) AS n FROM accounts WHERE email = '${email.toLowerCase().replaceAll("'", "''")}'`
  const out = execFileSync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'd1',
      'execute',
      'catalyst',
      '--local',
      '--json',
      '--command',
      sql,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const parsed = JSON.parse(out) as Array<{ results: Array<{ n: number }> }>
  const n = parsed[0]?.results[0]?.n
  if (typeof n !== 'number') throw new Error(`Unexpected D1 output: ${out}`)
  return n
}

export async function fillAuthForm(
  page: Page,
  email: string,
  pass: string,
  button: 'Create account' | 'Log in',
): Promise<void> {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(pass)
  await page.getByRole('button', { name: button }).click()
}

/** Signs up through the screen and waits for Products. */
export async function signUp(page: Page, email = newEmail()): Promise<string> {
  await page.goto('/signup')
  await fillAuthForm(page, email, password, 'Create account')
  await expect(
    page.getByRole('heading', { name: 'Products', exact: true }),
  ).toBeVisible()
  return email
}

/** Creates a product from the Products screen and returns its id from the URL. */
export async function createProduct(page: Page, name: string): Promise<string> {
  await page.goto('/products')
  await page.getByRole('button', { name: 'Create product' }).click()
  await page.getByLabel('Product name').fill(name)
  await page.getByRole('button', { name: 'Create product' }).click()
  await expect(page).toHaveURL(/\/products\/prod_[^/]+\/keys$/)
  const match = /\/products\/(prod_[^/]+)\//.exec(page.url())
  if (!match?.[1]) throw new Error(`No product id in ${page.url()}`)
  return match[1]
}
