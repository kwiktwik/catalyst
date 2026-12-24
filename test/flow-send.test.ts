import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { channelsPath } from './channels'
import { fakeCalls } from './fixtures/fake-channel'
import {
  checkOk,
  createFlowOk,
  end,
  type FlowJson,
  flowCall,
  message,
  publishOk,
  wait,
} from './flows'
import { consume, track } from './ingest'
import { productRows } from './retention'
import { newWebhookSetup, type Setup } from './rules'

/** KWIK-2176: what the flow builder asks of the API besides stages 8 and 9. */

afterEach(() => {
  vi.unstubAllGlobals()
  fakeCalls.length = 0
})

async function connectFake(setup: Setup): Promise<string> {
  const response = await call('POST', channelsPath(setup.productId), {
    session: setup.session,
    body: {
      kind: 'fake',
      name: 'Fake',
      config: { account: 'Acme', token: 'good' },
    },
  })
  return ((await response.json()) as { channel: { id: string } }).channel.id
}

const fake = (id: string, channel_id: string, tags: string[]) => ({
  id,
  type: 'message',
  channel_id,
  message: { outcome: 'sent', tags },
})

/** The addresses and tags the fake kind was asked to send. */
const sends = () =>
  fakeCalls.flatMap((one) =>
    one.type === 'send' ? [[one.to, one.message.tags]] : [],
  )

const refusal = async (response: Response) => ({
  status: response.status,
  ...((await response.json()) as { error: { code: string } }).error,
})

it('10.4: "Send to me" sends the messages on the tested path to the typed address, and nothing to the person or a webhook', async () => {
  const setup = await newWebhookSetup()
  const channel = await connectFake(setup)
  await track(setup, {
    event: 'cart_abandoned',
    event_id: 'e1',
    user_id: 'u_1',
    traits: { fake_id: 'their address', plan: 'pro' },
  })
  await consume(setup.queue.take(), setup.env)
  setup.receiver.received.length = 0
  const flow = await createFlowOk(setup, {
    trigger: { event: 'cart_abandoned' },
    steps: [
      fake('s1', channel, ['one']),
      wait('s2', 3600),
      message('s3', setup.channelId, 'to the server'),
      {
        id: 's4',
        type: 'condition',
        all: [{ path: 'traits.plan', op: 'eq', value: 'pro' }],
        yes: [fake('s5', channel, ['two'])],
        no: [fake('s6', channel, ['not on the path']), end('s7')],
      },
    ],
  })
  const before = await productRows(setup.productId)
  fakeCalls.length = 0
  const send = (more: object = {}) =>
    flowCall(setup, 'POST', `/${flow.id}/send`, {
      event_id: 'e1',
      trait: 'fake_id',
      to: 'my address',
      revision: flow.revision,
      ...more,
    })

  const sent = await send()
  expect(sent.status).toBe(200)
  expect(await sent.json()).toEqual({
    messages: [
      { step_id: 's1', sent: true, reason: null },
      { step_id: 's5', sent: true, reason: null },
    ],
  })
  expect(sends()).toEqual([
    ['my address', ['one']],
    ['my address', ['two']],
  ])
  expect(setup.receiver.received).toEqual([])
  const after = await productRows(setup.productId)
  expect(after.deliveries).toEqual(before.deliveries)
  expect(after.flow_runs).toEqual(before.flow_runs)

  fakeCalls.length = 0
  for (const [more, status, code] of [
    [{ to: ' ' }, 400, 'invalid_to'],
    [{ trait: 'email' }, 400, 'invalid_to'],
    [{ event_id: 'e2' }, 400, 'invalid_event_id'],
    [{ revision: flow.revision + 1 }, 409, 'changed'],
  ] as const) {
    expect(await refusal(await send(more))).toMatchObject({ status, code })
  }
  // The address of someone who unsubscribed is refused before anything is sent.
  await env.DB.prepare(
    `INSERT INTO suppressions (product_id, medium, user_id, source, created_at)
     VALUES (?, 'fake', 'u_1', 'dashboard', ?)`,
  )
    .bind(setup.productId, Date.now())
    .run()
  expect(await refusal(await send({ to: 'their address' }))).toMatchObject({
    status: 409,
    code: 'unsubscribed',
  })
  expect(sends()).toEqual([])
  // It is about the address, not about the person the event is from.
  expect((await send()).status).toBe(200)
})

it('10.6: messages that follow each other with no wait on any way are warned about, and may be published', async () => {
  const setup = await newWebhookSetup()
  const say = (id: string) => message(id, setup.channelId)
  const condition = (id: string, yes: unknown[], no: unknown[]) => ({
    id,
    type: 'condition',
    all: [{ path: 'traits.plan', op: 'exists' }],
    yes,
    no,
  })
  const warned = async (steps: unknown[]) => {
    const flow = await createFlowOk(setup, {
      trigger: { event: 'signed_up' },
      steps,
    })
    const { problems, warnings } = await checkOk(setup, flow.id)
    expect(problems).toEqual([])
    expect((await publishOk(setup, flow.id)).status).toBe('on')
    return warnings.map((one) => one.step_id)
  }
  expect(await warned([say('a'), say('b'), wait('w'), say('c')])).toEqual(['b'])
  // One side waits and the other does not.
  expect(
    await warned([
      say('a'),
      condition('if', [wait('w'), say('b')], [say('c')]),
      say('d'),
    ]),
  ).toEqual(['c', 'd'])
  // Whoever would get both has left.
  expect(
    await warned([condition('if', [say('a'), end('e')], []), say('b')]),
  ).toEqual([])
})

it('10.1: a flow says whether its draft is what was published', async () => {
  const setup = await newWebhookSetup()
  const draft = (text: string) => ({
    trigger: { event: 'signed_up' },
    steps: [message('s1', setup.channelId, text)],
  })
  type Flow = FlowJson & { unpublished_changes: boolean }
  const flow = (await createFlowOk(setup, draft(' Hi '))) as Flow
  expect(flow.unpublished_changes).toBe(false)
  const save = async (body: object) => {
    const response = await flowCall(setup, 'PATCH', `/${flow.id}`, body)
    const saved = ((await response.json()) as { flow: Flow }).flow
    return saved.unpublished_changes
  }
  expect(await publishOk(setup, flow.id)).toMatchObject({
    unpublished_changes: false,
    draft: { steps: [{ message: { text: 'Hi' } }] },
  })
  expect(await save({ name: 'Another name' })).toBe(false)
  expect(await save({ draft: draft('Hello') })).toBe(true)
  // An edit that is taken back is none.
  expect(await save({ draft: draft('Hi') })).toBe(false)
})
