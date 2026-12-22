import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { connectWebhookOk } from './channels'
import { fakeCalls } from './fixtures/fake-channel'
import { receiverUrl } from './receiver'
import { createRuleOk, deliveryRows, drainAll, drainEvents } from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  linkOf,
  newEmailSetup,
  pathOf,
  postForm,
  suppressionRows,
  v1,
} from './unsubscribe'
import {
  clearDeliveries,
  connectKind,
  hour,
  onlyDelivery,
  receivedAt,
  tickAndDrain,
  trackOk,
} from './waits'

/** KWIK-1732 T4 (R4) and T8 (R8): the check `dispatch` makes before each send. */

beforeEach(async () => {
  await clearDeliveries()
  fakeCalls.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const message = { subject: 'Hello', html: '<p>Hello</p>' }

function emailRule(setup: EmailSetup, waitSeconds = 0) {
  return createRuleOk(setup, {
    name: 'Email',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message,
    wait_seconds: waitSeconds,
  })
}

function fakeSends() {
  return fakeCalls.filter((c) => c.type === 'send')
}

it('T4: after the link in the first email is used, the next email is skipped: unsubscribed and send is not called', async () => {
  const setup = await newEmailSetup()
  await emailRule(setup)
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })

  await trackOk(setup, { event: 'signed_up', user_id: 'u_1', event_id: 'e_1' })
  await drainAll(setup)
  expect(emailsSent(setup.provider)).toHaveLength(1)
  const link = linkOf(emailsSent(setup.provider)[0])
  expect((await postForm(pathOf(link))).status).toBe(200)

  await trackOk(setup, { event: 'signed_up', user_id: 'u_1', event_id: 'e_2' })
  await drainAll(setup)
  const rows = await deliveryRows(setup.productId)
  expect(rows).toHaveLength(2)
  expect(rows.find((r) => r.event_id === 'e_1')?.status).toBe('sent')
  expect(rows.find((r) => r.event_id === 'e_2')).toMatchObject({
    status: 'skipped',
    reason: 'unsubscribed',
    sent_at: null,
    provider_message_id: null,
  })
  expect(emailsSent(setup.provider)).toHaveLength(1)
})

it('T4: a delivery scheduled before the unsubscribe is skipped when its tick fires', async () => {
  const setup = await newEmailSetup()
  await emailRule(setup, 3600)
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  const eventId = await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  expect(await drainEvents(setup)).toEqual([])
  const waiting = await onlyDelivery(setup.productId)
  expect(waiting.status).toBe('scheduled')

  const answer = await v1(setup, 'unsubscribe', {
    user_id: 'u_1',
    medium: 'email',
  })
  expect(answer.status).toBe(200)
  expect((await onlyDelivery(setup.productId)).status).toBe('scheduled')

  const due = (await receivedAt(setup.productId, eventId)) + hour
  expect(await tickAndDrain(setup, due)).toEqual([waiting.id])
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'skipped',
    reason: 'unsubscribed',
  })
  expect(emailsSent(setup.provider)).toHaveLength(0)
})

it("T4: the same user's delivery on another medium and another user's email are still sent", async () => {
  const setup = await newEmailSetup()
  const fakeId = await connectKind(setup, 'fake', 'Fake one')
  await emailRule(setup)
  await createRuleOk(setup, {
    name: 'Fake',
    event_name: 'signed_up',
    channel_id: fakeId,
    message: { outcome: 'sent' },
  })
  await identifyOk(setup, 'u_1', { email: 'asha@example.com', fake_id: 'f_1' })
  await identifyOk(setup, 'u_2', { email: 'ravi@example.com' })
  const answer = await v1(setup, 'unsubscribe', {
    user_id: 'u_1',
    medium: 'email',
  })
  expect(answer.status).toBe(200)

  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await trackOk(setup, { event: 'signed_up', user_id: 'u_2' })
  await drainAll(setup)

  const rows = await deliveryRows(setup.productId)
  const of = (userId: string, channelId: string) =>
    rows.find((r) => r.user_id === userId && r.channel_id === channelId)
  expect(of('u_1', setup.channelId)).toMatchObject({
    status: 'skipped',
    reason: 'unsubscribed',
  })
  expect(of('u_1', fakeId)?.status).toBe('sent')
  expect(of('u_2', setup.channelId)?.status).toBe('sent')
  expect(fakeSends()).toMatchObject([{ to: 'f_1' }])
  expect(emailsSent(setup.provider).map((r) => r.json?.to)).toEqual([
    ['ravi@example.com'],
  ])
})

it('T8: with a suppression row for every medium a webhook delivery is sent, and its body has no unsubscribe URL', async () => {
  const setup = await newEmailSetup()
  setup.provider.on(receiverUrl, { status: 200 })
  const webhook = await connectWebhookOk(setup.session, setup.productId)
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: webhook.id,
    message: { text: 'Hello {{ user.id }}' },
  })

  const kinds = (await (
    await call('GET', '/api/channel-kinds', { session: setup.session })
  ).json()) as { kinds: Array<{ medium: string }> }
  const mediums = [...new Set(kinds.kinds.map((k) => k.medium))].sort()
  expect(mediums).toEqual(['email', 'fake', 'webhook', 'whatsapp'])
  // Straight into D1, so the row for `webhook` is there whatever the routes allow.
  await env.DB.batch(
    mediums.map((medium) =>
      env.DB.prepare(
        "INSERT INTO suppressions (product_id, medium, user_id, source, created_at) VALUES (?1, ?2, 'u_1', 'api', 1)",
      ).bind(setup.productId, medium),
    ),
  )
  expect(await suppressionRows(setup.productId)).toHaveLength(mediums.length)

  setup.provider.requests.length = 0
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  expect((await onlyDelivery(setup.productId)).status).toBe('sent')
  expect(setup.provider.requests).toHaveLength(1)
  const [request] = setup.provider.requests
  expect(request?.url).toBe(receiverUrl)
  expect(request?.json?.text).toBe('Hello u_1')
  expect(request?.body).not.toContain('/u/')
  expect(request?.body.toLowerCase()).not.toContain('unsubscribe')
})
