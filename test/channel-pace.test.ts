import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { oldestOverdueSeconds } from '../src/worker/pipeline/tick'
import { call } from './api'
import { channelsPath, connectWebhookOk } from './channels'
import {
  flowMessages,
  flowOf,
  liveFlow,
  message,
  newFlowSetup,
  pump,
  textsSent,
  tickPump,
  turnOff,
} from './flows'
import { connectMcp, createAgentKeyOk } from './mcp'
import {
  deliveryRows,
  drainEvents,
  newWebhookSetup,
  patchRule,
  type RuleJson,
  rulesPath,
  type Setup,
} from './rules'
import {
  clearDeliveries,
  day,
  dispatchAt,
  hour,
  minute,
  onlyDelivery,
  setDelivery,
  tickAt,
  trackOk,
} from './waits'

/** The pace of a channel (docs/CHANNELS.md, "Pace"). Time is only the `now` given to the queues and the cron. */

beforeEach(async () => {
  await clearDeliveries()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM channel_tries'),
    env.DB.prepare(
      'UPDATE channels SET pace_per_minute = NULL, pace_per_day = NULL',
    ),
  ])
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const switches = 'flows,transactional,channel_pace'

/** On a whole ten minutes, at least a day from now: past every `received_at`. */
const start = (Math.floor(Date.now() / day) + 2) * day

type PaceBody = { per_minute: number | null; per_day: number | null }

const setPace = (setup: Setup, pace: PaceBody, preview = switches) =>
  call('PATCH', channelsPath(setup.productId, setup.channelId), {
    session: setup.session,
    env: { ...env, PREVIEW_FEATURES: preview },
    body: { pace },
  })

async function newPaced(
  pace: Partial<PaceBody>,
  preview = switches,
): Promise<Setup> {
  const made = await newFlowSetup()
  const setup = { ...made, env: { ...made.env, PREVIEW_FEATURES: preview } }
  const response = await setPace(setup, {
    per_minute: null,
    per_day: null,
    ...pace,
  })
  expect(response.status).toBe(200)
  return setup
}

async function ruleOn(setup: Setup, event_name: string, more: object = {}) {
  const response = await call('POST', rulesPath(setup.productId), {
    session: setup.session,
    env: { ...env, PREVIEW_FEATURES: switches },
    body: {
      name: event_name,
      event_name,
      channel_id: setup.channelId,
      wait_seconds: 60,
      message: { text: '{{ user.id }}' },
      ...more,
    },
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { rule: RuleJson }).rule
}

/** `count` people do `event`; their messages are due at `start`, a second apart, the last person first. */
async function due(setup: Setup, event: string, count: number, from = start) {
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    ids.push(await trackOk(setup, { event, user_id: `${event}_${i}` }))
  }
  await drainEvents(setup)
  for (const row of await deliveryRows(setup.productId)) {
    const at = ids.indexOf(row.event_id)
    if (at < 0) continue
    await setDelivery(row.id, { due_at: from + (count - at) * 1000 })
  }
}

const sentCount = (setup: Setup) => setup.receiver.received.length

const read = async (setup: Setup) => {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/deliveries`,
    { session: setup.session },
  )
  return (
    (await response.json()) as {
      deliveries: {
        status: string
        due_at: string | null
        waits_for: string | null
        attempts: number
      }[]
    }
  ).deliveries
}

it('sends at most N in a minute, in order of their time, and the rest waits without an attempt', async () => {
  const setup = await newPaced({ per_minute: 10 })
  await ruleOn(setup, 'signed_up')
  await due(setup, 'signed_up', 25)

  await tickPump(setup, start + minute)
  expect(sentCount(setup)).toBe(10)
  const waiting = (await read(setup)).filter((one) => one.status !== 'sent')
  expect(waiting).toHaveLength(15)
  for (const one of waiting) {
    expect(one).toMatchObject({
      status: 'scheduled',
      waits_for: 'pace',
      due_at: null,
      attempts: 0,
    })
  }
  // Nothing of it is late.
  expect(await oldestOverdueSeconds(setup.env, start + hour)).toBe(0)

  // The same minute has no more places, whoever asks.
  await tickPump(setup, start + minute + 30_000)
  expect(sentCount(setup)).toBe(10)
  await tickPump(setup, start + 2 * minute)
  expect(sentCount(setup)).toBe(20)
  await tickPump(setup, start + 3 * minute)

  // The last person was due first.
  const expected = Array.from({ length: 25 }, (_, i) => `signed_up_${24 - i}`)
  const sent = textsSent(setup)
  for (const [from, to] of [
    [0, 10],
    [10, 20],
    [20, 25],
  ] as const) {
    expect(new Set(sent.slice(from, to))).toEqual(
      new Set(expected.slice(from, to)),
    )
  }
  for (const row of await deliveryRows(setup.productId)) {
    expect(row).toMatchObject({ status: 'sent', attempts: 1 })
  }
})

it('sends at most N in 24 hours, counting what went out before the pace was set', async () => {
  const setup = await newPaced({})
  await ruleOn(setup, 'signed_up')
  await due(setup, 'signed_up', 3)
  await tickPump(setup, start + minute)
  expect(sentCount(setup)).toBe(3)

  // The past 24 hours are read from `sent_at`, by the real clock.
  await env.DB.prepare(
    'UPDATE deliveries SET sent_at = ?1 WHERE product_id = ?2',
  )
    .bind(Date.now() - hour, setup.productId)
    .run()
  await setPace(setup, { per_minute: null, per_day: 5 })
  await env.DB.prepare(
    'UPDATE channel_tries SET start = start + ?1 WHERE product_id = ?2',
  )
    .bind(
      start - Math.floor((Date.now() - hour) / (10 * minute)) * 10 * minute,
      setup.productId,
    )
    .run()

  await ruleOn(setup, 'came_back')
  await due(setup, 'came_back', 8)
  await tickPump(setup, start + 2 * minute)
  await tickPump(setup, start + 12 * hour)
  expect(sentCount(setup)).toBe(5)
  // A piece of ten minutes counts until all of it is 24 hours old.
  await tickPump(setup, start + day + 5 * minute)
  expect(sentCount(setup)).toBe(5)
  await tickPump(setup, start + day + 10 * minute)
  expect(sentCount(setup)).toBe(10)
  await tickPump(setup, start + 2 * day + 20 * minute)
  expect(sentCount(setup)).toBe(11)
})

it('keeps both limits at once', async () => {
  const setup = await newPaced({ per_minute: 2, per_day: 5 })
  await ruleOn(setup, 'signed_up')
  await due(setup, 'signed_up', 9)
  const after: number[] = []
  for (let i = 1; i <= 5; i++) {
    await tickPump(setup, start + i * minute)
    after.push(sentCount(setup))
  }
  expect(after).toEqual([2, 4, 5, 5, 5])
})

it('lets transactional messages go ahead of older marketing', async () => {
  const setup = await newPaced({ per_minute: 2 })
  await ruleOn(setup, 'signed_up')
  await ruleOn(setup, 'order_paid', { transactional: true })
  await due(setup, 'signed_up', 3)
  await due(setup, 'order_paid', 3, start + 30_000)
  for (let i = 1; i <= 3; i++) await tickPump(setup, start + i * minute)
  expect(textsSent(setup).map((text) => text.replace(/_\d$/, ''))).toEqual([
    'order_paid',
    'order_paid',
    'order_paid',
    'signed_up',
    'signed_up',
    'signed_up',
  ])
})

it('gives the last place to one of the messages that ask for it at the same moment', async () => {
  const setup = await newPaced({ per_minute: 3 })
  await ruleOn(setup, 'signed_up', { wait_seconds: 0 })
  for (let i = 0; i < 12; i++) {
    await trackOk(setup, { event: 'signed_up', user_id: `u_${i}` })
  }
  const sends = (await drainEvents(setup)) as { id: string }[]
  await Promise.all(sends.map(({ id }) => dispatchAt(setup, [id], start)))
  expect(sentCount(setup)).toBe(3)
  const rows = await deliveryRows(setup.productId)
  expect(rows.filter((row) => row.status === 'sent')).toHaveLength(3)
  expect(
    rows.filter((row) => row.status === 'scheduled' && row.attempts === 0),
  ).toHaveLength(9)
})

it('lets go of no more than there are places while others are still on their way', async () => {
  const setup = await newPaced({ per_minute: 3 })
  await ruleOn(setup, 'signed_up')
  await due(setup, 'signed_up', 8)
  const first = await tickAt(setup, start + minute)
  expect(first.ids).toHaveLength(3)
  expect((await tickAt(setup, start + 2 * minute)).ids).toEqual([])
  // A new message that is not in the line takes nobody's place.
  await ruleOn(setup, 'came_back', { wait_seconds: 0 })
  await trackOk(setup, { event: 'came_back', user_id: 'late' })
  await pump(setup, start + 2 * minute)
  expect(textsSent(setup)).toEqual([])
  await dispatchAt(setup, first.ids, start + 2 * minute)
  expect(sentCount(setup)).toBe(3)
})

it('ends a message that waited 72 hours, and none earlier', async () => {
  const setup = await newPaced({ per_minute: null, per_day: 1 })
  await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  // Always somebody transactional before it.
  await ruleOn(setup, 'order_paid', { transactional: true })
  await due(setup, 'order_paid', 5, start - minute)
  await tickPump(setup, start)
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pump(setup, start)
  expect(await flowMessages(setup.productId)).toEqual(['s1 scheduled'])

  // Past the 24 hours after which a flow's late message ends.
  await tickPump(setup, start + 25 * hour)
  await tickPump(setup, start + 3 * day - 1)
  expect(await flowMessages(setup.productId)).toEqual(['s1 scheduled'])
  await tickPump(setup, start + 3 * day)
  expect(await flowMessages(setup.productId)).toEqual([
    's1 skipped held_too_long',
  ])
  const [row] = (await deliveryRows(setup.productId)).filter(
    (one) => one.reason === 'held_too_long' && one.user_id === 'u_1',
  )
  expect(row).toMatchObject({ last_error: 'pace', attempts: 0 })
})

it('counts a retry, which waits its turn like the others', async () => {
  const setup = await newPaced({ per_minute: 1 })
  await ruleOn(setup, 'signed_up')
  await due(setup, 'signed_up', 1)
  setup.receiver.reply(503)
  await tickPump(setup, start + minute)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'scheduled',
    attempts: 1,
    due_at: start + 2 * minute,
  })
  setup.receiver.reply(200)
  await due(setup, 'signed_up', 1, start)
  await tickPump(setup, start + 2 * minute)
  await tickPump(setup, start + 3 * minute)
  expect(sentCount(setup)).toBe(3)
  const rows = await deliveryRows(setup.productId)
  expect(rows.map((row) => row.attempts).sort()).toEqual([1, 2])
})

it('ends what waits when its rule or flow is turned off, and moves it with its channel', async () => {
  const setup = await newPaced({ per_minute: 1 })
  const rule = await ruleOn(setup, 'signed_up')
  const moved = await ruleOn(setup, 'came_back')
  const flow = await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  await due(setup, 'signed_up', 3)
  await due(setup, 'came_back', 2)
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pump(setup, start + 2 * minute)
  await tickPump(setup, start + 3 * minute)
  const waiting = (await read(setup)).filter((one) => one.waits_for === 'pace')
  expect(waiting.length).toBeGreaterThanOrEqual(4)

  await patchRule(setup, rule.id, { enabled: false })
  await turnOff(setup, flow.id, 'stop')
  const other = await connectWebhookOk(setup.session, setup.productId)
  await patchRule(setup, moved.id, { channel_id: other.id })
  setup.receiver.received.length = 0
  // The other channel has no pace: both at once.
  await tickPump(setup, start + 4 * minute)
  const rows = await deliveryRows(setup.productId)
  const ended = (id: string) =>
    rows
      .filter((row) => row.rule_id === id && row.status !== 'sent')
      .map((row) => `${row.status} ${row.reason}`)
  expect(new Set(ended(rule.id))).toEqual(new Set(['skipped rule_off']))
  expect(ended(moved.id)).toEqual([])
  expect(ended(flow.id).every((one) => one === 'skipped flow_off')).toBe(true)
})

it('goes on at once when the pace is taken away', async () => {
  const setup = await newPaced({ per_minute: 1 })
  await ruleOn(setup, 'signed_up')
  await due(setup, 'signed_up', 6)
  await tickPump(setup, start + minute)
  expect(
    (await setPace(setup, { per_minute: null, per_day: null })).status,
  ).toBe(200)
  await tickPump(setup, start + minute + 1000)
  expect(sentCount(setup)).toBe(6)
})

it('with the switch off a stored pace holds and may be taken away, but nobody can set one', async () => {
  const setup = await newPaced({ per_minute: 2 })
  const off = { ...setup, env: { ...setup.env, PREVIEW_FEATURES: 'flows' } }
  await ruleOn(off, 'signed_up')
  await due(off, 'signed_up', 5)
  await tickPump(off, start + minute)
  expect(sentCount(off)).toBe(2)

  for (const pace of [
    { per_minute: 3, per_day: null },
    { per_minute: 2, per_day: 100 },
  ]) {
    const refused = await setPace(off, pace, 'flows')
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({
      error: { code: 'invalid_pace' },
    })
  }
  // Saving the form as it is changes nothing.
  const same = await setPace(off, { per_minute: 2, per_day: null }, 'flows')
  expect(same.status).toBe(200)
  const gone = await setPace(off, { per_minute: null, per_day: null }, 'flows')
  expect(await gone.json()).toMatchObject({
    channel: { pace: { per_minute: null, per_day: null } },
  })
})

it.each([
  { per_minute: 0, per_day: null },
  { per_minute: 1001, per_day: null },
  { per_minute: null, per_day: 1.5 },
])('refuses the pace %j', async (pace) => {
  const setup = await newPaced({})
  expect((await setPace(setup, pace)).status).toBe(400)
})

it('without a pace nothing changes, also beside a product whose line is long', async () => {
  const slow = await newPaced({ per_minute: 1 })
  await ruleOn(slow, 'slow')
  await due(slow, 'slow', 5)

  // The same product under the Worker with the switch on and off.
  const ends: unknown[] = []
  for (const preview of [switches, 'flows']) {
    const made = await newWebhookSetup()
    const setup = { ...made, env: { ...made.env, PREVIEW_FEATURES: preview } }
    await ruleOn(setup, 'signed_up')
    const off = await ruleOn(setup, 'came_back')
    await ruleOn(setup, 'order_paid', {
      message: { text: '{{ user.traits.first_name }}' },
    })
    for (const event of ['signed_up', 'came_back', 'order_paid']) {
      await due(setup, event, 4)
    }
    await patchRule(setup, off.id, { enabled: false })
    const { result, ids } = await tickAt(setup, start + minute)
    expect(result.published).toBeGreaterThanOrEqual(12)
    await dispatchAt(setup, ids, start + minute)
    ends.push(
      (await deliveryRows(setup.productId))
        .map(({ status, reason, attempts, last_error, user_id }) =>
          [user_id, status, reason, attempts, last_error].join(' '),
        )
        .sort(),
    )
  }
  expect(ends[0]).toEqual(ends[1])
  expect(ends[0]).toEqual(
    [
      ...[0, 1, 2, 3].map((i) => `came_back_${i} skipped rule_off 1 `),
      ...[0, 1, 2, 3].map(
        (i) =>
          `order_paid_${i} skipped missing_variable 1 user.traits.first_name`,
      ),
      ...[0, 1, 2, 3].map((i) => `signed_up_${i} sent  1 `),
    ].sort(),
  )
})

it('an agent makes a link that fills the pace in, only with the switch on', async () => {
  const setup = await newPaced({ per_minute: 5 })
  const { secret } = await createAgentKeyOk(setup, 'build')
  const input = { channel_id: setup.channelId, pace: { per_day: 1000 } }

  const mcp = await connectMcp(secret, setup.env)
  const { json } = await mcp.tool('request_channel_change', input)
  expect(json).toMatchObject({ status: 'needs_person' })
  expect(
    Object.fromEntries(new URL(String(json.url)).searchParams),
  ).toStrictEqual({ 'pace.per_day': '1000' })
  expect((await mcp.tool('list_channels', {})).json).toMatchObject({
    channels: [{ pace: { per_minute: 5, per_day: null } }],
  })

  const off = await connectMcp(secret, {
    ...setup.env,
    PREVIEW_FEATURES: 'flows',
  })
  expect((await off.tool('request_channel_change', input)).isError).toBe(true)
})
