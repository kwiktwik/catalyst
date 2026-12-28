import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { decideFlows, dispatch } from '../src/worker/pipeline'
import { call } from './api'
import {
  end,
  flowMessages,
  flowOf,
  hour,
  message,
  minute,
  newFlowSetup,
  pump,
  pumpEvents,
  runRows,
  stepsPassed,
  textsSent,
  tickPump,
  wait,
} from './flows'
import { newEventId, type Setup } from './rules'
import { agoIso, receivedAt, trackOk } from './waits'

/** KWIK-2547, C17: one run per order (docs/FLOWS.md). */

afterEach(() => {
  vi.unstubAllGlobals()
})

let setup: Setup
beforeEach(async () => {
  const made = await newFlowSetup()
  setup = {
    ...made,
    env: {
      ...made.env,
      PREVIEW_FEATURES: 'flows,flow_key,message_conditions',
    },
  }
})

const key = 'properties.order_id'

const api = (method: string, path: string, body?: unknown, at = setup.env) =>
  call(method, `/api/products/${setup.productId}${path}`, {
    session: setup.session,
    env: at,
    body,
  })

async function create(draft: unknown, at = setup.env) {
  const made = await api('POST', '/flows', { name: 'Payment', draft }, at)
  const json = (await made.json()) as {
    flow?: { id: string }
    error?: { code: string }
  }
  return { status: made.status, id: json.flow?.id, code: json.error?.code }
}

async function publish(draft: unknown, flowId?: string): Promise<string> {
  const id = flowId ?? (await create(draft)).id
  if (flowId) {
    expect((await api('PATCH', `/flows/${id}`, { draft })).status).toBe(200)
  }
  const live = await api('POST', `/flows/${id}/publish`, {})
  expect(live.status, await live.clone().text()).toBe(200)
  return id as string
}

const reminder = (more: object = {}) =>
  flowOf(
    [
      wait('w', 3600),
      message('m', setup.channelId, 'Pay {{ event.properties.order_id }}'),
    ],
    { key, ...more },
  )

type Of = { order?: unknown; agoMs?: number; name?: string; id?: string }

/** One event of `u_1`, decided at once. Answers what it made of the flow. */
async function send({
  order,
  agoMs = 0,
  name = 'cart_abandoned',
  id = newEventId(),
}: Of) {
  await trackOk(setup, {
    event: name,
    user_id: 'u_1',
    event_id: id,
    occurred_at: agoIso(agoMs),
    ...(order === undefined ? {} : { properties: { order_id: order } }),
  })
  await pumpEvents(setup)
  const row = await env.DB.prepare(
    'SELECT outcomes FROM events WHERE product_id = ?1 AND event_id = ?2',
  )
    .bind(setup.productId, id)
    .first<{ outcomes: string }>()
  return (JSON.parse(row?.outcomes ?? '[]') as { result: string }[])
    .map((one) => one.result)
    .join()
}

const paid = (order: unknown, agoMs = minute) =>
  send({ name: 'order_paid', order, agoMs })

const inside = async () =>
  (await runRows(setup.productId))
    .filter((run) => run.status === 'active')
    .map((run) => (run as unknown as { run_key: string }).run_key)
    .sort()

it('two orders of one person: the one that is paid ends, the other gets its message', async () => {
  await publish(reminder())
  expect(await send({ order: 'A', agoMs: 10 * minute })).toBe('matched')
  expect(await send({ order: 'B', agoMs: 10 * minute })).toBe('matched')
  expect(await send({ order: 'A', agoMs: 9 * minute })).toBe('already_in_flow')
  expect(await inside()).toEqual([`${key}=A`, `${key}=B`])
  await paid('A')
  expect(await inside()).toEqual([`${key}=B`])
  await tickPump(setup, Date.now() + 2 * hour)
  expect(textsSent(setup)).toEqual(['Pay B'])
})

it('an exit event without the property, or with none that can be used, ends nothing', async () => {
  await publish(reminder())
  await send({ order: 'A', agoMs: 10 * minute })
  for (const order of [undefined, null, '', {}, ['A'], 'x'.repeat(201)]) {
    await paid(order)
  }
  expect(await inside()).toEqual([`${key}=A`])
  await tickPump(setup, Date.now() + 2 * hour)
  expect(textsSent(setup)).toEqual(['Pay A'])
})

it('a trigger event without the property starts nothing, and says why', async () => {
  await publish(reminder())
  expect(await send({ id: 'none' })).toBe('condition_failed')
  expect(await send({ order: {} })).toBe('condition_failed')
  expect(await runRows(setup.productId)).toEqual([])
  const response = await api('GET', '/events?event_id=none')
  expect(await response.text()).toContain(`"path":"${key}","op":"exists"`)
})

it('17 and "17" are one value, on the way in and out', async () => {
  await publish(reminder())
  await send({ order: 17, agoMs: 10 * minute })
  expect(await send({ order: '17', agoMs: 9 * minute })).toBe('already_in_flow')
  await paid('17')
  expect(await inside()).toEqual([])
})

it('of two events of one order at the same moment one starts a run', async () => {
  await publish(reminder())
  for (const id of ['e1', 'e2']) {
    await trackOk(setup, {
      event: 'cart_abandoned',
      user_id: 'u_1',
      event_id: id,
      properties: { order_id: 'A' },
    })
  }
  await pumpEvents(setup)
  expect(await inside()).toEqual([`${key}=A`])
  // Handled again: nothing changes.
  const of = { product_id: setup.productId, event_id: 'e2' }
  await decideFlows(setup.env, of, Date.now())
  expect(await runRows(setup.productId)).toHaveLength(1)
})

it('an exit that arrives in another order is found when the run goes on and before a send', async () => {
  await publish(
    flowOf([wait('w', 60), message('m', setup.channelId, 'Pay')], { key }),
  )
  // Paid B only: stored without the consumer, as if it was still on its way.
  await send({ order: 'A', agoMs: 10 * minute })
  await send({ order: 'B', agoMs: 10 * minute })
  await trackOk(setup, {
    event: 'order_paid',
    user_id: 'u_1',
    event_id: 'paid_b',
    properties: { order_id: 'B' },
  })
  const now = Date.now() + 5 * minute
  // The runs stand as they did before the exit event was looked at.
  await pumpEvents(setup)
  await env.DB.prepare(
    `UPDATE flow_runs SET status = 'active', exit_reason = NULL, step_id = 'w', due_at = ?1`,
  )
    .bind(now)
    .run()
  await tickPump(setup, now)
  expect(await flowMessages(setup.productId)).toEqual(['m sent'])
  expect(
    (await runRows(setup.productId)).map((run) => run.exit_reason).sort(),
  ).toEqual(['exit_event_happened', null])

  // The message of A waits for a retry when A is paid: only its own order stops it.
  const { results } = await env.DB.prepare('SELECT id FROM deliveries').all<{
    id: string
  }>()
  const id = results[0]?.id as string
  const again = async () => {
    await env.DB.prepare("UPDATE deliveries SET status = 'queued', due_at = ?1")
      .bind(now)
      .run()
    await dispatch(setup.env, id, now)
    return flowMessages(setup.productId)
  }
  expect(await again()).toEqual(['m sent'])
  await paid('A', 0)
  expect(await again()).toEqual(['m skipped exit_event_happened'])
})

it('"has happened since" counts only events with the same value', async () => {
  await publish(
    flowOf(
      [
        wait('w', 3600),
        {
          id: 'c',
          type: 'condition',
          all: [{ event: 'cart_opened', op: 'happened' }],
          yes: [end('yes')],
          no: [end('no')],
        },
      ],
      { key },
    ),
  )
  await send({ order: 'A', agoMs: 10 * minute })
  await send({ order: 'B', agoMs: 10 * minute })
  await send({ order: 'A', agoMs: minute, name: 'cart_opened' })
  await send({ agoMs: minute, name: 'cart_opened' })
  await tickPump(setup, Date.now() + 2 * hour)
  const ends = (await stepsPassed(setup.productId)).filter((step) =>
    /^(yes|no) /.test(step),
  )
  expect(ends.sort()).toEqual(['no done', 'yes done'])
})

it('"not again for" counts for each value by itself', async () => {
  await publish(reminder({ no_reentry_seconds: 24 * 3600 }))
  await send({ order: 'A', agoMs: 10 * minute })
  await paid('A', 9 * minute)
  expect(await inside()).toEqual([])
  expect(await send({ order: 'A' })).toBe('entered_recently')
  expect(await send({ order: 'B' })).toBe('matched')
})

it('a key that comes, changes or goes with a new version compares the start events', async () => {
  const id = await publish(reminder({ key: undefined }))
  await send({ order: 'A', agoMs: 10 * minute })
  expect(await inside()).toEqual([''])
  await publish(reminder(), id)
  expect(await send({ order: 'A' })).toBe('already_in_flow')
  expect(await send({ order: 'B' })).toBe('matched')
  // The run without a key ends on any order_paid, as its version says.
  await paid('Z', 0)
  expect(await inside()).toEqual([`${key}=B`])
  await publish(reminder({ key: undefined }), id)
  expect(await send({ order: 'C' })).toBe('already_in_flow')
})

it('"Remove from flow" and deleting the user take every run', async () => {
  const id = await publish(reminder())
  await send({ order: 'A' })
  await send({ order: 'B' })
  const at = await api('GET', '/users/u_1/flows')
  expect(await at.json()).toMatchObject({
    flows: [
      {
        at: [
          { key: { path: key, value: 'A' }, times: 1 },
          { key: { path: key, value: 'B' }, times: 1 },
        ],
      },
    ],
  })
  const people = await api('GET', `/flows/${id}/people/w`)
  expect(await people.json()).toMatchObject({
    people: [{ key: { value: 'A' } }, { key: { value: 'B' } }],
  })
  const timeline = await api('GET', '/users/u_1/timeline')
  expect(await timeline.text()).toContain('"value":"A"')
  await api('DELETE', `/users/u_1/flows/${id}`)
  expect(await inside()).toEqual([])
  await send({ order: 'C' })
  expect((await api('DELETE', '/users/u_1')).status).toBe(200)
  expect(await runRows(setup.productId)).toEqual([])
})

it('Test looks at the same value', async () => {
  const id = (await create(reminder({ no_reentry_seconds: 24 * 3600 }))).id
  await send({ order: 'A', agoMs: 10 * minute, id: 'a' })
  await send({ agoMs: 10 * minute, id: 'none' })
  await paid('B')
  const stops = async (event_id: string) => {
    const response = await api('POST', `/flows/${id}/test`, { event_id })
    const json = (await response.json()) as { stops: { code: string }[] }
    return json.stops.map((stop) => stop.code)
  }
  expect(await stops('a')).toEqual([])
  expect(await stops('none')).toEqual(['condition_failed'])
  await paid('A')
  expect(await stops('a')).toEqual(['exit_event_happened'])
})

const check = async (draft: unknown) => {
  const { id } = await create(draft)
  const response = await api('GET', `/flows/${id}/check`)
  return (await response.json()) as {
    problems: { field: string }[]
    warnings: { step_id: string | null; field?: string; message: string }[]
  }
}

it('the check: a wrong key, and recent events that lack it', async () => {
  for (const wrong of [
    'traits.a',
    'order_id',
    'properties.',
    'properties.a"b',
  ]) {
    expect((await check(reminder({ key: wrong }))).problems).toMatchObject([
      { field: 'key' },
    ])
  }
  await send({ order: 'A' })
  await paid('A')
  expect((await check(reminder())).warnings).toEqual([])
  await paid(undefined)
  // A week and a day old: not told about any more.
  await send({})
  await env.DB.prepare(
    "UPDATE events SET received_at = received_at - 8 * 86400000 WHERE name = 'cart_abandoned'",
  ).run()
  const found = await check(reminder())
  expect(found.problems).toEqual([])
  expect(found.warnings).toEqual([
    {
      step_id: null,
      field: 'exit_events.0',
      message:
        '1 of the latest 2 order_paid events have no usable properties.order_id. Such an event takes nobody out of the flow.',
    },
  ])
})

it('switched off nobody can set a key, and live flows keep running', async () => {
  const off = { ...setup.env, PREVIEW_FEATURES: 'flows' }
  expect(await create(reminder(), off)).toMatchObject({
    status: 400,
    code: 'invalid_key',
  })
  const id = await publish(reminder())
  setup.env = off
  const save = async (draft: unknown) =>
    (await api('PATCH', `/flows/${id}`, { draft })).status
  expect(await save(reminder())).toBe(200)
  expect(await save(reminder({ key: 'properties.cart_id' }))).toBe(400)
  await send({ order: 'A', agoMs: 10 * minute })
  await send({ order: 'B', agoMs: 10 * minute })
  await paid('A')
  expect(await inside()).toEqual([`${key}=B`])
})

it('R0: a flow that uses neither runs the same with the parts on and off', async () => {
  const seen: unknown[] = []
  for (const parts of ['flows', 'flows,flow_key,message_conditions']) {
    const made = await newFlowSetup()
    setup = { ...made, env: { ...made.env, PREVIEW_FEATURES: parts } }
    const id = await publish(
      flowOf([
        message('m1', setup.channelId),
        wait('w', 3600),
        {
          id: 'c',
          type: 'condition',
          all: [
            { event: 'cart_opened', op: 'not_happened' },
            { path: 'properties.order_id', op: 'eq', value: 'A' },
          ],
          yes: [message('m2', setup.channelId)],
          no: [end('e')],
        },
      ]),
    )
    const first = await send({ order: 'A', agoMs: 10 * minute, id: 'e1' })
    const second = await send({ order: 'B', agoMs: 9 * minute })
    await pump(setup)
    await tickPump(setup, (await receivedAt(setup.productId, 'e1')) + 2 * hour)
    const third = await send({ order: 'C', agoMs: 8 * minute })
    await paid(undefined)
    const stored = await env.DB.prepare(
      'SELECT definition FROM flow_versions WHERE flow_id = ?1',
    )
      .bind(id)
      .first<string>('definition')
    const { results } = await env.DB.prepare(
      'SELECT step_id, result, found FROM flow_run_steps WHERE product_id = ?1 ORDER BY rowid',
    )
      .bind(setup.productId)
      .all()
    seen.push({
      outcomes: [first, second, third],
      stored: stored?.replaceAll(setup.channelId, 'channel'),
      results,
      runs: (await runRows(setup.productId)).map((run) => [
        run.status,
        run.exit_reason,
        (run as unknown as { run_key: string }).run_key,
      ]),
      messages: await flowMessages(setup.productId),
      texts: textsSent(setup),
    })
  }
  expect(seen[0]).toEqual(seen[1])
  expect(seen[0]).toMatchObject({
    outcomes: ['matched', 'already_in_flow', 'matched'],
    stored: expect.not.stringContaining('key'),
    results: [
      { step_id: 'm1', result: 'done', found: null },
      { step_id: 'w', result: 'done', found: null },
      { step_id: 'c', result: 'yes', found: null },
      { step_id: 'm2', result: 'done', found: null },
      { step_id: 'm1', result: 'done', found: null },
    ],
    runs: [
      ['finished', null, ''],
      ['ended', 'exit_event_happened', ''],
    ],
  })
})
