import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { doneSteps, sendSample, statusOf } from './home'
import { drain, newIngest, track } from './ingest'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  newWebhookSetup,
  patchRule,
  rulesPath,
} from './rules'

/** KWIK-2170 4.2 and 4.3: the five steps, and the sample event. */

afterEach(() => {
  vi.unstubAllGlobals()
})

async function eventNames(owner: { productId: string; session: string }) {
  const response = await call(
    'GET',
    `/api/products/${owner.productId}/event-names`,
    { session: owner.session },
  )
  return (
    (await response.json()) as {
      event_names: { name: string; sample: boolean }[]
    }
  ).event_names.map(({ name, sample }) => ({ name, sample }))
}

it('4.2: a new product has five open steps, each with what to do next', async () => {
  const ingest = await newIngest()
  const status = await statusOf(ingest)
  expect(status).toMatchObject({
    product: { name: 'Shop' },
    sending: false,
    problems: [],
    can_send_sample: true,
    totals: { sent: 0, delivered: 0, skipped: 0, failed: 0 },
    latest_messages: [],
  })
  expect(status.steps.map((step) => step.id)).toEqual([
    'connect_app',
    'connect_channel',
    'write_message',
    'test',
    'turn_on',
  ])
  for (const step of status.steps) {
    expect(step.done, step.id).toBe(false)
    expect(step.detail, step.id).not.toBe('')
    expect(step.next?.text, step.id).toMatch(/\.$/)
  }
  // Only what can be done now has a button.
  expect(status.steps.map((step) => step.next?.action ?? null)).toEqual([
    null,
    { label: 'Connect a channel', path: 'channels/new' },
    null,
    null,
    null,
  ])
})

it('4.2: each step ticks by itself, and the first sent message ends the setup', async () => {
  const setup = await newWebhookSetup()
  expect(await doneSteps(setup)).toEqual(['connect_channel'])

  await track(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'signed_up:u_1',
  })
  await drainAll(setup)
  let status = await statusOf(setup)
  expect(status.steps[0]).toMatchObject({
    done: true,
    detail: 'signed_up received just now',
    next: null,
  })
  expect(status.steps[2]?.next?.action).toEqual({
    label: 'Create rule',
    path: 'rules/new?event=signed_up',
  })

  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  status = await statusOf(setup)
  expect(status.steps[3]?.next).toMatchObject({
    action: { label: 'Test', path: `rules/${rule.id}/test` },
    rule: { id: rule.id, name: 'Welcome' },
  })

  const tested = await call(
    'POST',
    `${rulesPath(setup.productId, rule.id)}/test`,
    { session: setup.session, body: { event_id: 'signed_up:u_1' } },
  )
  expect(tested.status).toBe(200)
  status = await statusOf(setup)
  expect(status.steps.map((step) => step.done)).toEqual([
    true,
    true,
    true,
    true,
    false,
  ])
  expect(status.steps[4]?.next).toMatchObject({
    action: { label: 'Turn on' },
    rule: { id: rule.id, name: 'Welcome' },
  })

  expect((await patchRule(setup, rule.id, { enabled: true })).status).toBe(200)
  status = await statusOf(setup)
  expect(status.steps.every((step) => step.done)).toBe(true)
  expect(status).toMatchObject({ sending: false, can_send_sample: false })

  await track(setup, { event: 'signed_up', user_id: 'u_2' })
  await drainAll(setup)
  status = await statusOf(setup)
  expect(status).toMatchObject({
    sending: true,
    totals: { sent: 1, delivered: 0, skipped: 0, failed: 0 },
    latest_messages: [{ status: 'sent' }],
  })
})

it('4.2: a rule that is on ticks Test without one, and a broken channel leaves step 2 open', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  expect(await doneSteps(setup)).toEqual([
    'connect_channel',
    'write_message',
    'test',
    'turn_on',
  ])
  await env.DB.prepare(
    "UPDATE channels SET status = 'error', status_reason = 'token expired' WHERE id = ?",
  )
    .bind(setup.channelId)
    .run()
  const [, channel] = (await statusOf(setup)).steps
  expect(channel).toMatchObject({
    done: false,
    next: {
      text: expect.stringContaining('token expired'),
      action: { label: 'Reconnect', path: `channels/${setup.channelId}/edit` },
    },
  })
})

it('4.2: another account gets 404 for the status and the sample event', async () => {
  const ingest = await newIngest()
  const other = await newIngest()
  const stranger = { productId: ingest.productId, session: other.session }
  for (const [method, path] of [
    ['GET', 'status'],
    ['POST', 'sample-event'],
  ] as const) {
    const response = await call(
      method,
      `/api/products/${ingest.productId}/${path}`,
      { session: stranger.session },
    )
    expect(response.status, path).toBe(404)
  }
  expect(await eventNames(ingest)).toEqual([])
})

it('4.3: a sample event leaves step 1 open, starts no rule and is marked', async () => {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    enabled: false,
  })
  const sent = await sendSample(setup)
  expect(sent.status).toBe(201)
  expect(await eventNames(setup)).toEqual([{ name: 'signed_up', sample: true }])

  const status = await statusOf(setup)
  expect(status.steps[0]).toMatchObject({ id: 'connect_app', done: false })
  expect(status.steps[0]?.detail).toContain('Only a sample event')

  const listed = await call('GET', `/api/products/${setup.productId}/events`, {
    session: setup.session,
  })
  const { events } = (await listed.json()) as {
    events: { event_id: string; sample: boolean; outcomes: unknown }[]
  }
  expect(events).toMatchObject([
    { name: 'signed_up', sample: true, outcomes: null },
  ])

  // Nothing went on a queue, and turning the rule on later does not reach back.
  expect(setup.queue.sent).toEqual([])
  await patchRule(setup, rule.id, { enabled: true })
  await drainAll(setup)
  expect(await deliveryRows(setup.productId)).toEqual([])
  expect(setup.receiver.received).toEqual([])
})

it('4.3: a sample is refused while a rule is on', async () => {
  const setup = await newWebhookSetup()
  await createRuleOk(setup, {
    event_name: 'other',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  const response = await sendSample(setup)
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ error: { code: 'rule_on' } })
  expect(await eventNames(setup)).toEqual([])
})

it('4.3: a real event with the name clears the mark, and a later sample does not bring it back', async () => {
  const ingest = await newIngest()
  await sendSample(ingest)
  await track(ingest, { event: 'signed_up', user_id: 'u_1' })
  await drain(ingest)
  expect(await eventNames(ingest)).toEqual([
    { name: 'signed_up', sample: false },
  ])
  expect(await doneSteps(ingest)).toEqual(['connect_app'])

  await sendSample(ingest)
  expect(await eventNames(ingest)).toEqual([
    { name: 'signed_up', sample: false },
  ])
  const { steps } = await statusOf(ingest)
  expect(steps[0]?.done).toBe(true)
})

it('4.4: every built-in kind says what it needs and where to find it', async () => {
  const { session } = await newIngest()
  const response = await call('GET', '/api/channel-kinds', { session })
  const { kinds } = (await response.json()) as {
    kinds: { kind: string; setup?: { need: string; where: string }[] }[]
  }
  const builtIn = kinds.filter((kind) => kind.kind !== 'fake')
  expect(builtIn).toHaveLength(3)
  for (const { kind, setup } of builtIn) {
    expect(setup?.length, kind).toBeGreaterThan(0)
    for (const item of setup ?? []) {
      expect(item.need, kind).not.toBe('')
      expect(item.where, kind).not.toBe('')
    }
  }
  // It is optional: a kind without one still connects.
  expect(kinds.find((kind) => kind.kind === 'fake')).not.toHaveProperty('setup')
})
