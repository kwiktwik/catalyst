import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { test as base, expect, type Page } from '@playwright/test'

/**
 * Every test calls from its own IP. `AUTH_LIMITER` allows 10 logins
 * a minute per IP, and the specs together make more than that.
 */
export const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use) => {
    const [a, b, c] = randomBytes(3)
    await use({ ...extraHTTPHeaders, 'cf-connecting-ip': `10.${a}.${b}.${c}` })
  },
})

export { expect }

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

/** `/products`: the list, or the first login's one question. */
const productsHeading = /^(Products|What is your product called\?)$/

/** Logs in with the `dev` provider (.dev.vars: LOGIN_PROVIDERS=dev). */
export async function fillLogin(page: Page, email: string): Promise<void> {
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', { name: 'Continue' }).click()
}

/** Logs in through the screen (the first login makes the account) and waits for Products, or for the question that a first login gets instead. */
export async function logIn(page: Page, email = newEmail()): Promise<string> {
  await page.goto('/login')
  await fillLogin(page, email)
  await expect(
    page.getByRole('heading', { name: productsHeading }),
  ).toBeVisible()
  return email
}

/** Answers the question that comes before a rule is turned on. */
export async function confirmTurnOn(page: Page): Promise<void> {
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Turn on' })
    .click()
}

/** Opens the `⋯` menu of a row or card and chooses one of its actions. */
export async function chooseMore(
  page: Page,
  of: string,
  action: string,
): Promise<void> {
  await page.getByRole('button', { name: `More for ${of}` }).click()
  await page.getByRole('menuitem', { name: action }).click()
}

/** Creates a product from the Products screen and returns its id from the URL. */
export async function createProduct(page: Page, name: string): Promise<string> {
  await page.goto('/products')
  await expect(
    page.getByRole('heading', { name: productsHeading }),
  ).toBeVisible()
  // With no product yet, the form is already there.
  const field = page.getByLabel('Product name')
  if ((await field.count()) === 0) {
    await page.getByRole('button', { name: 'Create product' }).click()
  }
  await field.fill(name)
  await page.getByRole('button', { name: 'Create product' }).click()
  await expect(page).toHaveURL(/\/products\/prod_[^/]+\/home$/)
  const match = /\/products\/(prod_[^/]+)\//.exec(page.url())
  if (!match?.[1]) throw new Error(`No product id in ${page.url()}`)
  return match[1]
}
