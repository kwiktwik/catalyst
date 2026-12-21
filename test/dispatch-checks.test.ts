import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { channelRows, channelsPath } from './channels'
import { fakeCalls } from './fixtures/fake-channel'
import { track } from './ingest'
import {
  consumeSends,
  createRuleOk,
  deleteRule,
  deliveryRows,
  drainAll,
  drainEvents,
  newWebhookSetup,
  patchRule,
  removeChannel,
  type Setup,
} from './rules'

beforeEach(() => {
  fakeCalls.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A rule on signed_up and one queued delivery for it, not yet dispatched. */
async function queuedDelivery() {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome {{ user.id }}' },
  })
  await track(setup, { event: 'signed_up', user_id: 'u_1' })
  const published = await drainEvents(setup)
  expect(published).toHaveLength(1)
  const [row] = await deliveryRows(setup.productId)
  expect(row?.status).toBe('queued')
  return { setup, rule, published }
}

async function connectFake(setup: Setup) {
  const response = await call('POST', channelsPath(setup.productId), {
    session: setup.session,
    body: {
      kind: 'fake',
      name: 'Fake one',
      config: { account: 'Acme', token: 'tok_live_abcdef123456' },
    },
  })
  expect(response.status).toBe(201)
  fakeCalls.length = 0
  return ((await response.json()) as { channel: { id: string } }).channel.id
}

function fakeSends() {
  return fakeCalls.filter((c) => c.type === 'send')
}

it('T7: a rule turned off before dispatch ends skipped: rule_off, and nothing is sent', async () => {
  const { setup, rule, published } = await queuedDelivery()
  expect((await patchRule(setup, rule.id, { enabled: false })).status).toBe(200)
  await consumeSends(published, setup.env)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({ status: 'skipped', reason: 'rule_off' })
  expect(setup.receiver.received).toHaveLength(0)
})

it('T7: a rule deleted before dispatch ends skipped: rule_off, and nothing is sent', async () => {
  const { setup, rule, published } = await queuedDelivery()
  expect((await deleteRule(setup, rule.id)).status).toBe(200)
  await consumeSends(published, setup.env)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({ status: 'skipped', reason: 'rule_off' })
  expect(setup.receiver.received).toHaveLength(0)
})

it('T7: a channel removed before dispatch ends skipped: channel_removed, and nothing is sent', async () => {
  const { setup, published } = await queuedDelivery()
  expect((await removeChannel(setup, setup.channelId)).status).toBe(200)
  await consumeSends(published, setup.env)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({ status: 'skipped', reason: 'channel_removed' })
  expect(setup.receiver.received).toHaveLength(0)
})

it('T7: the fake kind and a profile without fake_id end skipped: no_address, and its send is not called', async () => {
  const setup = await newWebhookSetup()
  const fakeId = await connectFake(setup)
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: fakeId,
    message: { outcome: 'sent' },
  })
  await track(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    traits: { name: 'No address' },
  })
  await drainAll(setup)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    status: 'skipped',
    reason: 'no_address',
    last_error: 'fake_id',
  })
  expect(fakeSends()).toHaveLength(0)
})

it('T8: a receiver answering 400 ends failed with 400 in the reason and the body in last_error', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome' },
  })
  setup.receiver.reply(400)
  await track(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)

  expect(setup.receiver.received).toHaveLength(1)
  const [row] = await deliveryRows(setup.productId)
  expect(row?.status).toBe('failed')
  expect(row?.reason).toContain('400')
  expect(row?.last_error).toBe('answer 400')
  expect(row?.sent_at).toBeNull()
  const [channel] = await channelRows(setup.productId)
  expect(channel?.status).toBe('ok')
})

it('T8: the fake kind returning channelBroken leaves the channel in error', async () => {
  const setup = await newWebhookSetup()
  const fakeId = await connectFake(setup)
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: fakeId,
    message: { outcome: 'broken' },
  })
  await track(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    traits: { fake_id: 'f_1' },
  })
  await drainAll(setup)

  expect(fakeSends()).toHaveLength(1)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    status: 'failed',
    reason: 'token revoked',
    to_address: 'f_1',
  })
  const fake = (await channelRows(setup.productId)).find(
    (channel) => channel.id === fakeId,
  )
  expect(fake).toMatchObject({
    status: 'error',
    status_reason: 'token revoked',
  })
})
