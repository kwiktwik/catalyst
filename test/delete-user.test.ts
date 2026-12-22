import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call, createKeyOk, createProduct } from './api'
import { connectWebhookOk } from './channels'
import { drain, eventRows, readUser } from './ingest'
import { productRows } from './retention'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  newWebhookSetup,
  type SendIngest,
  type Setup,
  sentBody,
} from './rules'
import {
  emailsSent,
  identifyOk,
  newEmailSetup,
  suppressionRows,
  v1,
} from './unsubscribe'
import {
  clearDeliveries,
  dispatchAt,
  hour,
  receivedAt,
  tickAt,
  trackOk,
} from './waits'

/** KWIK-1734 T4 (R4) and T10: `DELETE /v1/users/:user_id`. */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

async function deleteUser(ingest: SendIngest, userId: string) {
  const response = await call(
    'DELETE',
    `/v1/users/${encodeURIComponent(userId)}`,
    { env: ingest.env, headers: { authorization: `Bearer ${ingest.key}` } },
  )
  return { status: response.status, body: await response.json() }
}

/** One rule that sends at once and one that waits an hour. */
async function twoRules(setup: Setup): Promise<void> {
  const rule = {
    channel_id: setup.channelId,
    message: { text: 'Hello {{ user.id }}' },
  }
  await createRuleOk(setup, { ...rule, event_name: 'signed_up' })
  await createRuleOk(setup, {
    ...rule,
    event_name: 'cart_abandoned',
    wait_seconds: 3600,
  })
}

/** A profile, two events, one `sent` and one `scheduled` delivery, and an unsubscribe. */
async function fillUser(setup: Setup, userId: string, prefix: string) {
  await identifyOk(setup, userId, { first_name: prefix })
  for (const event of ['signed_up', 'cart_abandoned']) {
    await trackOk(setup, {
      event,
      user_id: userId,
      event_id: `${prefix}:${event}`,
    })
  }
  await drainAll(setup)
  const body = { user_id: userId, medium: 'email' }
  expect((await v1(setup, 'unsubscribe', body)).status).toBe(200)
}

/** The product's rows that name a user, split into this user's and everyone else's. */
async function rowsByUser(productId: string, userId: string) {
  const all = await productRows(productId)
  const pick = (own: boolean) =>
    Object.fromEntries(
      ['profiles', 'events', 'deliveries', 'suppressions'].map((table) => [
        table,
        (all[table] ?? []).filter((row) => (row.user_id === userId) === own),
      ]),
    )
  return { own: pick(true), others: pick(false) }
}

it('T4: removes one user of one product, keeps the unsubscribe, and a waiting delivery makes no request', async () => {
  const first = await newWebhookSetup()
  await twoRules(first)
  // A second product of the same account, with the same user id in it.
  const productId = await createProduct(first.session, 'Second shop')
  const second: Setup = {
    ...first,
    productId,
    key: (await createKeyOk(first.session, productId)).secret,
    channelId: (await connectWebhookOk(first.session, productId)).id,
  }
  await twoRules(second)

  await fillUser(first, 'user_a', 'first-a')
  await fillUser(first, 'user_b', 'first-b')
  await fillUser(second, 'user_a', 'second-a')

  const before = await rowsByUser(first.productId, 'user_a')
  expect(before.own.profiles).toHaveLength(1)
  expect(before.own.events).toHaveLength(2)
  expect(before.own.deliveries?.map((row) => row.status).sort()).toEqual([
    'scheduled',
    'sent',
  ])
  expect(before.own.suppressions).toHaveLength(1)
  const waitingId = before.own.deliveries?.find(
    (row) => row.status === 'scheduled',
  )?.id as string
  const due =
    (await receivedAt(second.productId, 'second-a:cart_abandoned')) + hour
  const secondBefore = await productRows(second.productId)

  expect(await deleteUser(first, 'user_a')).toEqual({
    status: 200,
    body: {
      ok: true,
      user_id: 'user_a',
      deleted: { profiles: 1, events: 2, deliveries: 2 },
    },
  })

  const after = await rowsByUser(first.productId, 'user_a')
  expect(after.own).toEqual({
    profiles: [],
    events: [],
    deliveries: [],
    suppressions: before.own.suppressions,
  })
  expect(after.others).toEqual(before.others)
  expect(await productRows(second.productId)).toEqual(secondBefore)

  expect(await deleteUser(first, 'user_a')).toEqual({
    status: 200,
    body: {
      ok: true,
      user_id: 'user_a',
      deleted: { profiles: 0, events: 0, deliveries: 0 },
    },
  })

  // Past every wait: the other two waiting deliveries go out, user A's does not.
  first.receiver.received.length = 0
  const { ids } = await tickAt(first, due)
  expect(ids).toHaveLength(2)
  expect(ids).not.toContain(waitingId)
  // Also when its id was already on the queue.
  await dispatchAt(first, [waitingId, ...ids], due)
  const sent = first.receiver.received.map(
    (_, i) => sentBody(first.receiver, i).event.event_id,
  )
  expect(sent.sort()).toEqual([
    'first-b:cart_abandoned',
    'second-a:cart_abandoned',
  ])
})

it('T4: no write key answers 401 and removes nothing', async () => {
  const setup = await newWebhookSetup()
  await identifyOk(setup, 'user_a', { first_name: 'Asha' })
  const before = await productRows(setup.productId)
  expect((await call('DELETE', '/v1/users/user_a')).status).toBe(401)
  expect(await productRows(setup.productId)).toEqual(before)
})

it('T10: a deleted user who is sent again starts with only the new traits and stays unsubscribed', async () => {
  const setup = await newEmailSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { subject: 'Hello', html: '<p>Hello</p>' },
  })
  await identifyOk(setup, 'u_1', { email: 'old@example.com', plan: 'gold' })
  await trackOk(setup, { event: 'visited', user_id: 'u_1', event_id: 'e_old' })
  await drain(setup)
  const body = { user_id: 'u_1', medium: 'email' }
  expect((await v1(setup, 'unsubscribe', body)).status).toBe(200)
  const suppressed = await suppressionRows(setup.productId)
  expect(suppressed).toHaveLength(1)

  expect((await deleteUser(setup, 'u_1')).status).toBe(200)
  expect((await readUser(setup, 'u_1')).profile).toBeNull()

  // Another user shows that the rule and the channel do send.
  await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_2',
    traits: { email: 'ravi@example.com' },
  })
  await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'e_new',
    traits: { email: 'new@example.com', first_name: 'Asha' },
  })
  await drainAll(setup)

  const user = await readUser(setup, 'u_1')
  expect(user.profile?.traits).toEqual({
    email: 'new@example.com',
    first_name: 'Asha',
  })
  const events = await eventRows(setup.productId)
  expect(
    events.filter((e) => e.user_id === 'u_1').map((e) => e.event_id),
  ).toEqual(['e_new'])

  const deliveries = await deliveryRows(setup.productId)
  expect(deliveries.find((d) => d.user_id === 'u_1')).toMatchObject({
    event_id: 'e_new',
    status: 'skipped',
    reason: 'unsubscribed',
  })
  expect(emailsSent(setup.provider).map((r) => r.json?.to)).toEqual([
    ['ravi@example.com'],
  ])
  expect(await suppressionRows(setup.productId)).toEqual(suppressed)
})
