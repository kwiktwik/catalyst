import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { decideFlows, type EventMessage } from '../src/worker/pipeline'
import {
  createFlowOk,
  flowCall,
  flowOf,
  handle,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  problemsOf,
  pumpEvents,
  runRows,
  wait,
} from './flows'
import { mcpFor } from './mcp'
import { newEventId, type Setup } from './rules'

/** KWIK-2545 C14: "a person who entered cannot enter again for N". */

afterEach(() => {
  vi.unstubAllGlobals()
})

const n = 24 * 60 * minute
const t0 = Date.now() - 3 * n

/** One event of `u_1` that arrives at `at` and is decided `late` ms after. Answers what the flow made of it. */
async function arrive(
  setup: Setup,
  at: number,
  { name = 'cart_abandoned', late = 0, eventId = newEventId() } = {},
) {
  const event: EventMessage = {
    type: 'event',
    product_id: setup.productId,
    event_id: eventId,
    user_id: 'u_1',
    name,
    occurred_at: at,
    received_at: at,
    properties: {},
    traits: null,
  }
  await handle(setup.env, event, at + late)
  await pumpEvents(setup, at + late)
  return resultOf(setup, eventId)
}

async function resultOf(setup: Setup, eventId: string) {
  const row = await env.DB.prepare(
    'SELECT outcomes FROM events WHERE product_id = ?1 AND event_id = ?2',
  )
    .bind(setup.productId, eventId)
    .first<{ outcomes: string }>()
  const outcomes = JSON.parse(row?.outcomes ?? '[]') as { result: string }[]
  return outcomes.map((outcome) => outcome.result).join()
}

const guarded = (setup: Setup, more: object = {}) =>
  flowOf([wait('s1', 60 * 60), message('s2', setup.channelId)], {
    no_reentry_seconds: n / 1000,
    ...more,
  })

it.each([
  ['every_time', 'still inside', false],
  ['every_time', 'ended early', true],
  ['once_at_a_time', 'still inside', false],
  ['once_at_a_time', 'ended early', true],
])(
  '%s, first run %s: nothing starts just before N, and at N it does',
  async (entry, _, ends) => {
    const setup = await newFlowSetup()
    await liveFlow(setup, guarded(setup, { entry }))
    expect(await arrive(setup, t0)).toBe('matched')
    if (ends) {
      await arrive(setup, t0 + minute, { name: 'order_paid' })
      expect(await runRows(setup.productId)).toMatchObject([
        { status: 'ended', exit_reason: 'exit_event_happened' },
      ])
    }
    expect(await arrive(setup, t0 + n - 1)).toBe('entered_recently')
    expect(await runRows(setup.productId)).toHaveLength(1)

    // The refused event moved nothing: N counts from the entry. Who is still inside is turned away for that.
    const inside = entry === 'once_at_a_time' && !ends
    expect(await arrive(setup, t0 + n)).toBe(
      inside ? 'already_in_flow' : 'matched',
    )
    expect(await runRows(setup.productId)).toHaveLength(inside ? 1 : 2)
  },
)

it('counts from the entry, not from the event, when the queue was behind', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, guarded(setup, { entry: 'every_time' }))
  await arrive(setup, t0, { late: 5 * minute })
  expect(await arrive(setup, t0 + n + minute)).toBe('entered_recently')
  expect(await arrive(setup, t0 + n + 5 * minute)).toBe('matched')
})

it('starts one run for two events at once, for a flow that takes a person every time too', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, guarded(setup, { entry: 'every_time' }))
  const ids = [newEventId(), newEventId()]
  for (const event_id of ids) {
    await env.DB.prepare(
      `INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties, flows_decided_at)
       VALUES (?1, ?2, 'cart_abandoned', 'u_1', ?3, ?3, '{}', NULL)`,
    )
      .bind(setup.productId, event_id, t0)
      .run()
  }
  await Promise.all(
    ids.map((event_id) =>
      decideFlows(setup.env, { product_id: setup.productId, event_id }, t0),
    ),
  )
  expect(await runRows(setup.productId)).toMatchObject([{ flow_id: flow.id }])
  const results = await Promise.all(ids.map((id) => resultOf(setup, id)))
  expect(results.sort()).toEqual(['entered_recently', 'matched'])
})

it('without it a person comes in again at once, and another flow does not count', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, guarded(setup, { entry: 'every_time' }), 'Guarded')
  await arrive(setup, t0)
  await liveFlow(
    setup,
    flowOf([wait('s1', 3600)], { entry: 'every_time' }),
    'Open',
  )
  expect(await arrive(setup, t0 + 1)).toBe('entered_recently,matched')
  expect(await arrive(setup, t0 + 2)).toBe('entered_recently,matched')
})

it.each([
  [60, []],
  [30 * 24 * 3600, []],
  [59, ['no_reentry_seconds']],
  [0, ['no_reentry_seconds']],
  [90.5, ['no_reentry_seconds']],
  [30 * 24 * 3600 + 1, ['no_reentry_seconds']],
])('checks %s seconds', async (no_reentry_seconds, fields) => {
  const setup = await newFlowSetup()
  const problems = await problemsOf(
    setup,
    guarded(setup, { no_reentry_seconds }),
  )
  expect(problems.map((problem) => problem.field)).toEqual(fields)
})

it('Test and explain say so', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, guarded(setup, { entry: 'every_time' }))
  const now = Date.now()
  const [first, second] = [newEventId(), newEventId()]
  await arrive(setup, now - 2 * minute, { eventId: first })
  await arrive(setup, now - minute, { eventId: second })
  const stopsOf = async (flowId: string, event_id: string) => {
    const response = await flowCall(setup, 'POST', `/${flowId}/test`, {
      event_id,
    })
    const { stops } = (await response.json()) as { stops: { code: string }[] }
    return stops.map((stop) => stop.code)
  }
  expect(await stopsOf(flow.id, second)).toEqual(['entered_recently'])
  const explained = await (await mcpFor(setup)).tool('explain', { id: second })
  expect(explained.json.rules).toMatchObject([
    { sentence: expect.stringContaining('does not take them in again') },
  ])
  // The event that started the run is not held against itself.
  expect(await stopsOf(flow.id, first)).toEqual([])
  const other = await createFlowOk(setup, guarded(setup), 'Other')
  expect(await stopsOf(other.id, second)).toEqual([])
})
