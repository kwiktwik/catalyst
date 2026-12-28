/// <reference lib="dom" />
import type { Page, Request } from '@playwright/test'
import { expect, test } from './helpers'
import {
  createRule,
  type LocalReceiver,
  productWithWebhook,
  q,
  startLocalReceiver,
} from './rules-setup'
import { check, sizes } from './screen-check'

/**
 * Lists that update by themselves (docs/SCREENS.md), for a reader who paged
 * down. The rows are written into D1, and the page's clock is moved,
 * so an update comes when a test wants one.
 */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

// A test makes a product and dozens of reads.
test.describe.configure({ timeout: 60_000 })

const second = 1000

/** Writes rows, through the dev server (`channels-worker.ts`). */
async function write(page: Page, sql: string) {
  const answer = await page.request.post('/api/test-d1', { data: sql })
  expect(answer.status()).toBe(200)
}

/** A product with messages `m_<number>`, a second apart; a higher number is newer. */
async function productWithMessages(page: Page, count: number) {
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  const rule = await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi' },
  })
  const start = Date.now() - 3600 * second
  /** Messages `from` up to and including `to`. */
  const add = (from: number, to: number) =>
    write(
      page,
      `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, attempts, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
       SELECT 'dlv_${productId}_' || i, ${q(productId)}, ${q(rule.id)}, 'e_' || i, 'm_' || i, ${q(channelId)}, 'queued', 1, ${start} + i * 1000, ${start} FROM n`,
    )
  const set = (user: string, status: string) =>
    write(
      page,
      `UPDATE deliveries SET status = ${q(status)} WHERE product_id = ${q(productId)} AND user_id = ${q(user)}`,
    )
  await add(1, count)
  return { productId, add, set }
}

const rows = (page: Page) => page.getByRole('table').locator('tbody tr')

/** The numbers of the listed rows, from the top. */
const listed = (page: Page) =>
  rows(page).evaluateAll((all) =>
    all.map((row) => Number(row.textContent?.match(/[mr]_(\d+)/)?.[1])),
  )

/** `from`, one less, … down to `to`. */
const down = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => from - i)

async function older(page: Page, count: number, button = 'Older') {
  await page.getByRole('button', { name: button, exact: true }).click()
  await expect(rows(page)).toHaveCount(count)
}

const listPath = /\/(deliveries|people\/w1)$/

/** Every read of the list from now on: its cursor, `''` for the first page. */
function reads(page: Page) {
  const seen: string[] = []
  page.on('request', (request) => {
    const { pathname, searchParams } = new URL(request.url())
    if (!listPath.test(pathname)) return
    seen.push(searchParams.get('before') ?? searchParams.get('after') ?? '')
  })
  return seen
}

/** Lets something start an update, and waits for the answers of its one or two reads. */
async function updateBy(page: Page, start: () => Promise<void>) {
  const asked: Request[] = []
  const add = (request: Request) => {
    if (listPath.test(new URL(request.url()).pathname)) asked.push(request)
  }
  page.on('request', add)
  await start()
  await expect.poll(() => asked.length, { timeout: 15_000 }).toBeGreaterThan(0)
  for (const request of asked) await (await request.response())?.finished()
  page.off('request', add)
}

const update = (page: Page) =>
  updateBy(page, () => page.clock.fastForward(5 * second))

test('an update reads two pages at most, and the rows below keep their place and still change', async ({
  page,
}) => {
  await page.clock.install()
  const { productId, add, set } = await productWithMessages(page, 220)
  await page.goto(`/products/${productId}/messages`)
  await expect(rows(page)).toHaveCount(50)
  for (const count of [100, 150, 200]) await older(page, count)

  const far = rows(page).filter({ hasText: 'm_60' })
  await far.scrollIntoViewIfNeeded()
  const top = () => far.evaluate((row) => row.getBoundingClientRect().top)
  const before = await top()
  const seen = reads(page)
  await add(221, 223)
  await update(page)
  await expect(rows(page)).toHaveCount(203)
  expect(await listed(page)).toEqual(down(223, 21))
  expect(Math.abs((await top()) - before)).toBeLessThan(2)

  // The first page is read each time, and one of the other three every other time.
  await set('m_60', 'sent')
  for (let i = 0; i < 6; i++) await update(page)
  await expect(far).toContainText('Sent')
  expect(seen.filter((cursor) => cursor === '')).toHaveLength(7)
  expect(seen.length).toBeLessThanOrEqual(11)

  // Coming back to the window is one update more, not every page.
  seen.length = 0
  await updateBy(page, () =>
    page.evaluate(() => {
      window.dispatchEvent(new Event('visibilitychange'))
    }),
  )
  expect(seen.length).toBeLessThanOrEqual(2)
  expect(await listed(page)).toEqual(down(223, 21))
})

test('more new rows than a page join the list; far more wait until the reader asks', async ({
  page,
}) => {
  await page.clock.install()
  const { productId, add, set } = await productWithMessages(page, 120)
  await page.goto(`/products/${productId}/messages`)
  await expect(rows(page)).toHaveCount(50)
  await older(page, 100)

  await add(121, 240)
  await update(page)
  await expect(rows(page)).toHaveCount(220)
  expect(await listed(page)).toEqual(down(240, 21))

  await add(241, 540)
  await update(page)
  const again = page.getByRole('button', { name: 'Show the latest' })
  await expect(again).toBeVisible()
  expect(await listed(page)).toEqual(down(240, 21))
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height })
    await check(page, 'messages held', name)
  }
  // What stays is still kept current.
  await set('m_200', 'sent')
  for (let i = 0; i < 5; i++) await update(page)
  await expect(rows(page).filter({ hasText: 'm_200' })).toContainText('Sent')
  await again.click()
  await expect(rows(page)).toHaveCount(50)
  await expect(again).toHaveCount(0)
  expect(await listed(page)).toEqual(down(540, 491))
})

test('rows that arrive while "Older" is on its way leave no hole, and another filter gets only its own', async ({
  page,
}) => {
  await page.clock.install()
  const { productId, add, set } = await productWithMessages(page, 120)
  await page.goto(`/products/${productId}/messages`)
  await expect(rows(page)).toHaveCount(50)

  let answer = () => {}
  const held = new Promise<void>((resolve) => {
    answer = resolve
  })
  await page.route(/\/deliveries\?before=/, async (route) => {
    await held
    await route.continue()
  })
  await page.getByRole('button', { name: 'Older', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Loading…' })).toBeVisible()
  await add(121, 123)
  await page.clock.fastForward(5 * second)
  await expect(rows(page).first()).toContainText('m_123')
  answer()
  await expect(rows(page)).toHaveCount(103)
  expect(await listed(page)).toEqual(down(123, 21))
  await page.unroute(/\/deliveries\?before=/)

  // The filter changes while an update of the whole list is on its way.
  let late = () => {}
  const slow = new Promise<void>((resolve) => {
    late = resolve
  })
  await page.route(/\/deliveries$/, async (route) => {
    await slow
    await route.continue()
  })
  await set('m_90', 'sent')
  await add(124, 124)
  const asked = page.waitForRequest(/\/deliveries$/)
  await page.clock.fastForward(5 * second)
  await asked
  await page.locator('select[name="status"]').selectOption('sent')
  await expect(rows(page)).toHaveCount(1)
  const answered = page.waitForResponse(/\/deliveries$/)
  late()
  await answered
  await update(page)
  expect(await listed(page)).toEqual([90])
  await page.locator('select[name="status"]').selectOption('')
  await expect(rows(page)).toHaveCount(104)
  expect(await listed(page)).toEqual(down(124, 21))
})

test('people at a step: who left goes, also from the middle, and who comes last is added', async ({
  page,
}) => {
  await page.clock.install()
  const { productId } = await productWithWebhook(page, receiver.url)
  const now = Date.now()
  const flow = `flow_${productId}`
  const draft = q(
    JSON.stringify({
      trigger: { event: 'cart_abandoned', conditions: [] },
      entry: 'every_time',
      exit_events: [],
      steps: [{ id: 'w1', type: 'wait', seconds: 86_400 }],
    }),
  )
  await write(
    page,
    `INSERT INTO flow_versions (id, product_id, flow_id, number, definition, created_at) VALUES ('ver_${flow}', ${q(productId)}, ${q(flow)}, 1, ${draft}, ${now})`,
  )
  await write(
    page,
    `INSERT INTO flows (id, product_id, name, status, draft, live_version_id, created_at, updated_at) VALUES (${q(flow)}, ${q(productId)}, 'Cart', 'on', ${draft}, 'ver_${flow}', ${now}, ${now})`,
  )
  /** People `r_<number>`; the wait of a higher number ends later. */
  const add = (from: number, to: number) =>
    write(
      page,
      `INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry, step_id, due_at, status, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
       SELECT 'run_${flow}_' || i, ${q(productId)}, ${q(flow)}, 'ver_${flow}', 'e_' || i, 'r_' || i, 'every_time', 'w1', ${now + 86_400 * second} + i * 1000, 'active', ${now}, ${now} FROM n`,
    )
  const leave = (from: number, to: number) =>
    write(
      page,
      `UPDATE flow_runs SET status = 'finished', step_id = NULL, due_at = NULL WHERE flow_id = ${q(flow)} AND CAST(substr(user_id, 3) AS INTEGER) BETWEEN ${from} AND ${to}`,
    )
  await add(1, 120)
  await page.goto(`/products/${productId}/flows/${flow}`)
  await page.getByRole('tab', { name: 'People' }).click()
  await expect(rows(page)).toHaveCount(50)
  await older(page, 100, 'More')
  await older(page, 120, 'More')

  await leave(1, 10)
  await leave(80, 80)
  await add(121, 122)
  const seen = reads(page)
  for (let i = 0; i < 6; i++) await update(page)
  const up = (from: number, to: number) => down(to, from).reverse()
  await expect.poll(() => listed(page)).toEqual([...up(11, 79), ...up(81, 122)])
  expect(seen.length).toBeLessThanOrEqual(9)
})
