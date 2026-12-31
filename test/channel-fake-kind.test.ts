import { beforeEach, expect, it } from 'vitest'
import { call, createProduct, login } from './api'
import { type ChannelJson, channelRows, channelsPath } from './channels'
import { fakeCalls, fakeChannel } from './fixtures/fake-channel'

beforeEach(() => {
  fakeCalls.length = 0
})

const config = { account: 'Acme', token: 'tok_live_abcdef123456' }

async function connectFake(
  session: string,
  productId: string,
  values: Record<string, unknown> = config,
) {
  return call('POST', channelsPath(productId), {
    session,
    body: { kind: 'fake', name: 'Fake one', config: values },
  })
}

async function sendTest(
  session: string,
  productId: string,
  channelId: string,
  message: Record<string, unknown>,
) {
  const response = await call(
    'POST',
    `${channelsPath(productId, channelId)}/test`,
    { session, body: { to: 'user-42', message } },
  )
  expect(response.status).toBe(200)
  return (await response.json()) as {
    result: { ok: boolean; reason?: string; channelBroken?: boolean }
    channel: ChannelJson
  }
}

it('T8: a kind added in one file and one line is listed, connected and test-sent through its own verify and send', async () => {
  const { session } = await login()
  const kinds = await call('GET', '/api/channel-kinds', { session })
  expect(kinds.status).toBe(200)
  const { kinds: list } = (await kinds.json()) as {
    kinds: Array<Record<string, unknown>>
  }
  expect(list.map((kind) => kind.kind)).toEqual([
    'webhook',
    'whatsapp_cloud',
    'email_resend',
    'email_cloudflare',
    'fake',
  ])
  expect(list.at(-1)).toEqual({
    kind: 'fake',
    label: 'Fake channel',
    medium: 'fake',
    recipientTrait: 'fake_id',
    configFields: fakeChannel.configFields,
    messageFields: fakeChannel.messageFields,
  })

  const productId = await createProduct(session)
  const connected = await connectFake(session, productId)
  expect(connected.status).toBe(201)
  const { channel } = (await connected.json()) as { channel: ChannelJson }
  expect(channel).toMatchObject({
    kind: 'fake',
    status: 'ok',
    config: { account: 'Acme' },
    secret_last4: { token: '3456' },
  })
  expect(fakeCalls).toEqual([{ type: 'verify', config }])

  const { result } = await sendTest(session, productId, channel.id, {
    outcome: 'sent',
    tags: ['vip', 'new'],
  })
  expect(result).toMatchObject({ ok: true })
  expect(fakeCalls[1]).toEqual({
    type: 'send',
    deliveryId: expect.stringMatching(/^test_/),
    config,
    to: 'user-42',
    message: { outcome: 'sent', tags: ['vip', 'new'] },
  })

  // The generic field checks apply to the new kind's fields too.
  const badSelect = await call(
    'POST',
    `${channelsPath(productId, channel.id)}/test`,
    { session, body: { to: 'user-42', message: { outcome: 'maybe' } } },
  )
  expect(badSelect.status).toBe(400)
  expect(await badSelect.json()).toMatchObject({
    error: { code: 'invalid_message.outcome' },
  })
  const noTo = await call(
    'POST',
    `${channelsPath(productId, channel.id)}/test`,
    { session, body: { message: { outcome: 'sent' } } },
  )
  expect(noTo.status).toBe(400)
  expect(await noTo.json()).toMatchObject({ error: { code: 'invalid_to' } })
})

it('T7: a send that returns channelBroken puts the channel in error with the reason; a successful verify returns it to ok', async () => {
  const { session } = await login()
  const productId = await createProduct(session)
  const connected = await connectFake(session, productId)
  const { channel } = (await connected.json()) as { channel: ChannelJson }

  const broken = await sendTest(session, productId, channel.id, {
    outcome: 'broken',
  })
  expect(broken.result).toMatchObject({
    ok: false,
    reason: 'token revoked',
    channelBroken: true,
  })
  expect(broken.channel).toMatchObject({
    status: 'error',
    status_reason: 'token revoked',
  })
  const listed = await call('GET', channelsPath(productId), { session })
  expect(await listed.json()).toMatchObject({
    channels: [
      { id: channel.id, status: 'error', status_reason: 'token revoked' },
    ],
  })

  // Reconnect: the edit form saved with the token left empty, verified again.
  const reconnect = await call('PATCH', channelsPath(productId, channel.id), {
    session,
    body: { config: { account: 'Acme', token: '' } },
  })
  expect(reconnect.status).toBe(200)
  expect(await reconnect.json()).toMatchObject({
    channel: { status: 'ok', status_reason: null },
  })
  expect(fakeCalls.filter((c) => c.type === 'verify')).toHaveLength(2)
  expect(fakeCalls.at(-1)).toEqual({ type: 'verify', config })
})

it('T9: a kind whose verify says "token expired" cannot be connected and saves no row', async () => {
  const { session } = await login()
  const productId = await createProduct(session)
  const response = await connectFake(session, productId, {
    account: 'Acme',
    token: 'expired',
  })
  expect(response.status).toBe(422)
  expect(await response.json()).toEqual({
    error: { code: 'verify_failed', message: 'token expired' },
  })
  expect(fakeCalls).toEqual([
    { type: 'verify', config: { account: 'Acme', token: 'expired' } },
  ])
  expect(await channelRows(productId)).toEqual([])
})
