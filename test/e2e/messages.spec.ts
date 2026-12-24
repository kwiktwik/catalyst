import type { Locator, Page } from '@playwright/test'
import { expect, test } from './helpers'
import {
  api,
  createRule,
  d1,
  type LocalReceiver,
  productWithWebhook,
  q,
  startLocalReceiver,
  writeKey,
} from './rules-setup'

/**
 * The Messages screen (KWIK-1726 T9). One delivery goes through the real
 * local queues to the spec's receiver; the rest, one for each status and
 * reason, are written straight into D1, as stage 9 cannot make all of them.
 */

let receiver: LocalReceiver

test.beforeAll(async () => {
  receiver = await startLocalReceiver()
})

test.afterAll(async () => {
  await receiver.close()
})

type Seed = {
  user: string
  rule: 'welcome' | 'cart'
  status: string
  label: string
  reason: string | null
  lastError?: string
  sentence: string
  toAddress?: string
  providerId?: string
  text?: string
  attempts?: number
}

// The sentences in docs/RULES.md ("Screens"), and for a reason without a code, the channel's own sentence.
const seeds: Seed[] = [
  {
    user: 'u_s01',
    rule: 'welcome',
    status: 'scheduled',
    label: 'Scheduled',
    reason: null,
    sentence: 'Waiting for its time to send.',
  },
  {
    user: 'u_s02',
    rule: 'cart',
    status: 'queued',
    label: 'Queued',
    reason: null,
    sentence: 'Being sent now.',
  },
  {
    user: 'u_s03',
    rule: 'welcome',
    status: 'sending',
    label: 'Sending',
    reason: null,
    sentence: 'Being sent now.',
  },
  {
    user: 'u_s04',
    rule: 'cart',
    status: 'sent',
    label: 'Sent',
    reason: null,
    sentence: 'Accepted by the provider, no delivery report',
    toAddress: '+919800000004',
    providerId: 'pm_seed_4',
    text: 'Seeded hello',
  },
  {
    user: 'u_s05',
    rule: 'welcome',
    status: 'skipped',
    label: 'Skipped',
    reason: 'rule_off',
    sentence: 'The rule was turned off or deleted before the message went out.',
  },
  {
    user: 'u_s06',
    rule: 'cart',
    status: 'skipped',
    label: 'Skipped',
    reason: 'channel_removed',
    sentence: 'The channel was removed before the message went out.',
  },
  {
    user: 'u_s07',
    rule: 'welcome',
    status: 'skipped',
    label: 'Skipped',
    reason: 'unless_event_happened',
    sentence:
      'The user did the rule\'s "unless" event after this one, so nothing was sent.',
  },
  {
    user: 'u_s08',
    rule: 'cart',
    status: 'skipped',
    label: 'Skipped',
    reason: 'no_address',
    lastError: 'phone',
    sentence: 'This user has no phone (the trait "phone" is not set).',
  },
  {
    user: 'u_s09',
    rule: 'welcome',
    status: 'skipped',
    label: 'Skipped',
    reason: 'unsubscribed',
    lastError: 'email',
    sentence: 'This person unsubscribed from email.',
  },
  {
    user: 'u_s10',
    rule: 'cart',
    status: 'skipped',
    label: 'Skipped',
    reason: 'missing_variable',
    lastError: 'user.traits.name',
    sentence:
      'The message uses {{ user.traits.name }}, this user has no value for it, and it has no default.',
  },
  {
    user: 'u_s11',
    rule: 'welcome',
    status: 'failed',
    label: 'Failed',
    reason: 'invalid_address',
    sentence: "The provider says the user's address is not valid.",
  },
  {
    user: 'u_s12',
    rule: 'cart',
    status: 'failed',
    label: 'Failed',
    reason: 'provider_rejected',
    sentence: 'The provider refused the message.',
  },
  {
    user: 'u_s13',
    rule: 'welcome',
    status: 'failed',
    label: 'Failed',
    reason: 'provider_unavailable',
    sentence: 'The provider could not be reached.',
  },
  {
    user: 'u_s14',
    rule: 'cart',
    status: 'failed',
    label: 'Failed',
    reason: 'retries_exhausted',
    sentence: 'Every retry failed, so Catalyst stopped trying.',
  },
  {
    user: 'u_s15',
    rule: 'welcome',
    status: 'failed',
    label: 'Failed',
    reason: 'outcome_unknown',
    sentence:
      'Catalyst could not tell whether the provider got the message, so it did not send it again.',
  },
  {
    user: 'u_s16',
    rule: 'cart',
    status: 'failed',
    label: 'Failed',
    reason: 'The webhook answered 400.',
    lastError: 'receiver says 400',
    sentence: 'The webhook answered 400.',
    toAddress: 'hook-16',
    text: 'Seeded failure',
    attempts: 3,
  },
]

type DeliveryJson = {
  id: string
  status: string
  event_id: string
  user_id: string
}

function dataRows(page: Page): Locator {
  return page.locator('table tbody tr')
}

function rowOf(page: Page, user: string): Locator {
  return dataRows(page).filter({ hasText: user })
}

/** A row's status label and, under it, the sentence for why. */
function statusOf(row: Locator): Locator {
  return row.locator('td:nth-child(4) > span')
}
function sentenceOf(row: Locator): Locator {
  return row.locator('td:nth-child(4) > p')
}

async function closeDrawer(page: Page) {
  await page.getByRole('button', { name: 'Close' }).click()
}

/** The value next to a label in the drawer. */
function detail(page: Page, label: string): Locator {
  return page
    .locator('dl dt', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]')
}

async function filter(page: Page, status: string, rule: string) {
  // Each label wraps its select, so its name also holds the options' text.
  const statuses = page.locator('select[name="status"]')
  const [value = ''] = await statuses.selectOption({ label: status })
  // It shows what the address has. A second pick before that would undo it.
  await expect(statuses).toHaveValue(value)
  await page.locator('select[name="rule_id"]').selectOption({ label: rule })
}

test('T9: Messages lists deliveries newest first with a sentence for each status and reason, filters them, and opens a row', async ({
  page,
}) => {
  test.setTimeout(90_000)
  const { productId, channelId } = await productWithWebhook(page, receiver.url)
  const welcome = await createRule(page, productId, {
    name: 'Welcome',
    event_name: 'signed_up',
    channel_id: channelId,
    message: { text: 'Hi {{ user.id }}' },
  })
  const cart = await createRule(page, productId, {
    name: 'Cart',
    event_name: 'cart_updated',
    channel_id: channelId,
    message: { text: 'Your cart' },
  })

  // An empty product says what will appear.
  await page.getByRole('link', { name: 'Messages', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/products/${productId}/messages$`))
  await expect(
    page.getByRole('heading', { name: 'No messages yet' }),
  ).toBeVisible()
  await expect(
    page.getByText(
      "Each message of your rules and flows shows here: sent, skipped with the reason, or failed with the provider's error.",
    ),
  ).toBeVisible()

  // One real send through the local queues.
  const key = await writeKey(page, productId)
  receiver.arrived.length = 0
  const tracked = await page.request.post('/v1/track', {
    headers: { authorization: `Bearer ${key}` },
    data: { event: 'signed_up', user_id: 'u_real' },
  })
  expect(tracked.status()).toBe(202)
  const { event_id: eventId } = (await tracked.json()) as { event_id: string }
  await expect
    .poll(
      async () => {
        const listed = await api<{ deliveries: DeliveryJson[] }>(
          page,
          'GET',
          `/api/products/${productId}/deliveries`,
        )
        return listed.body.deliveries.map((d) => d.status)
      },
      { timeout: 30_000 },
    )
    .toEqual(['sent'])
  expect(receiver.arrived).toHaveLength(1)

  // The rest, older than the real one, one second apart.
  const start = Date.now() - 60 * 60 * 1000
  const values = seeds.map((seed, index) => {
    const at = start + index * 1000
    const ruleId = seed.rule === 'welcome' ? welcome.id : cart.id
    return `(${[
      q(`dlv_seed_${productId}_${index}`),
      q(productId),
      q(ruleId),
      q(eventId),
      q(seed.user),
      q(channelId),
      q(seed.status),
      q(seed.reason),
      q(seed.attempts ?? (seed.status === 'scheduled' ? 0 : 1)),
      q(seed.toAddress ?? null),
      q(seed.text ? JSON.stringify({ text: seed.text }) : null),
      q(seed.providerId ?? null),
      q(seed.lastError ?? null),
      q(seed.status === 'sent' ? at : null),
      q(at),
      q(at),
    ].join(', ')})`
  })
  d1(
    `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, reason, attempts, to_address, rendered, provider_message_id, last_error, sent_at, created_at, updated_at) VALUES ${values.join(', ')}`,
  )

  // Newest first: the real one, then the seeds from the last written.
  const expectedOrder = ['u_real', ...seeds.map((s) => s.user).reverse()]
  await expect(dataRows(page)).toHaveCount(expectedOrder.length, {
    // The list reads them again by itself.
    timeout: 15_000,
  })
  await expect(dataRows(page).locator('td:nth-child(1)')).toHaveText(
    expectedOrder,
  )

  // A status label and the sentence for every status and reason.
  for (const seed of seeds) {
    const row = rowOf(page, seed.user)
    await expect(statusOf(row)).toHaveText(seed.label)
    await expect(row.locator('td:nth-child(3)')).toHaveText(
      seed.rule === 'welcome' ? 'Welcome' : 'Cart',
    )
    await expect(sentenceOf(row)).toHaveText(seed.sentence)
  }
  await expect(sentenceOf(rowOf(page, 'u_real'))).toHaveText(
    'Accepted by the provider, no delivery report',
  )

  // The status filter narrows the list.
  await filter(page, 'Failed', 'All rules and flows')
  await expect(page).toHaveURL(/[?&]status=failed(&|$)/)
  const failed = seeds.filter((s) => s.status === 'failed').map((s) => s.user)
  await expect(dataRows(page).locator('td:nth-child(1)')).toHaveText(
    failed.reverse(),
  )

  // The rule filter narrows it.
  await filter(page, 'All statuses', 'Cart')
  await expect(page).toHaveURL(new RegExp(`[?&]rule_id=${cart.id}(&|$)`))
  const cartUsers = seeds.filter((s) => s.rule === 'cart').map((s) => s.user)
  await expect(dataRows(page).locator('td:nth-child(1)')).toHaveText(
    cartUsers.reverse(),
  )

  // Both together.
  await filter(page, 'Skipped', 'Welcome')
  const both = seeds
    .filter((s) => s.rule === 'welcome' && s.status === 'skipped')
    .map((s) => s.user)
  await expect(dataRows(page).locator('td:nth-child(1)')).toHaveText(
    both.reverse(),
  )
  await page.getByRole('button', { name: 'Clear' }).click()
  await expect(dataRows(page)).toHaveCount(expectedOrder.length)

  // An opened failed row: message, address, error, attempts, the event.
  await rowOf(page, 'u_s16').locator('td:nth-child(1)').click()
  await expect(detail(page, 'Message')).toContainText('Seeded failure')
  await expect(detail(page, 'Address')).toHaveText('hook-16')
  await expect(detail(page, "Provider's id")).toHaveText('None')
  await expect(detail(page, 'Error')).toHaveText('receiver says 400')
  await expect(detail(page, 'Attempts')).toHaveText('3')
  await expect(detail(page, 'Event')).toHaveText(eventId)
  await closeDrawer(page)

  // An opened sent row: the provider's id.
  await rowOf(page, 'u_s04').locator('td:nth-child(1)').click()
  await expect(detail(page, 'Message')).toContainText('Seeded hello')
  await expect(detail(page, 'Address')).toHaveText('+919800000004')
  await expect(detail(page, "Provider's id")).toHaveText('pm_seed_4')
  await expect(detail(page, 'Error')).toHaveText('None')
  await expect(detail(page, 'Attempts')).toHaveText('1')
  await closeDrawer(page)

  // The real one: its rendered message, and the link to its event.
  await rowOf(page, 'u_real').locator('td:nth-child(1)').click()
  await expect(detail(page, 'Message')).toContainText('Hi u_real')
  await expect(detail(page, 'Attempts')).toHaveText('1')
  await detail(page, 'Event').getByRole('link', { name: eventId }).click()
  await expect(page).toHaveURL(
    new RegExp(
      `/products/${productId}/events\\?event_id=${encodeURIComponent(eventId)}$`,
    ),
  )
  await expect(page.getByText(eventId).first()).toBeVisible()
})
