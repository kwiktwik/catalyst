import type { APIRequestContext, Page } from '@playwright/test'
import { expect } from './helpers'

/** Creates a write key on the Keys screen and returns it, as a person copies it. */
export async function createWriteKey(page: Page, productId: string) {
  await page.goto(`/products/${productId}/keys`)
  await page.getByRole('button', { name: 'Create key', exact: true }).click()
  await page.getByLabel('Key name').fill('Server')
  await page.getByRole('button', { name: 'Create key', exact: true }).click()
  const shown = page.locator('code', { hasText: /^ck_/ })
  await expect(shown).toBeVisible()
  return (await shown.textContent()) ?? ''
}

export type TrackBody = {
  event: string
  user_id: string
  event_id?: string
  traits?: Record<string, unknown>
  properties?: Record<string, unknown>
}

/** Sends events the way a customer's server does, a few at a time. */
export async function sendEvents(
  request: APIRequestContext,
  key: string,
  bodies: TrackBody[],
) {
  for (let i = 0; i < bodies.length; i += 20) {
    const responses = await Promise.all(
      bodies.slice(i, i + 20).map((data) =>
        request.post('/v1/track', {
          headers: { authorization: `Bearer ${key}` },
          data,
        }),
      ),
    )
    for (const response of responses) expect(response.status()).toBe(202)
  }
}

/** Waits until the local events consumer has stored `count` events. */
export async function waitForStored(
  request: APIRequestContext,
  productId: string,
  count: number,
) {
  await expect
    .poll(
      async () => {
        let total = 0
        let before: string | null = null
        do {
          const url: string = `/api/products/${productId}/events${before ? `?before=${encodeURIComponent(before)}` : ''}`
          const response = await request.get(url)
          const page = (await response.json()) as {
            events: unknown[]
            next_before: string | null
          }
          total += page.events.length
          before = page.next_before
        } while (before)
        return total
      },
      { timeout: 30_000 },
    )
    .toBe(count)
}

/** The data rows of the events table (an opened row adds a detail row). */
export function eventRows(page: Page) {
  return page.locator('table tbody tr[aria-expanded]')
}
