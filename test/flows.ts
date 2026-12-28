import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import {
  advanceRun,
  decideFlows,
  dispatch,
  type EventMessage,
  type FlowEventMessage,
  processEvent,
  type RunMessage,
  tick,
} from '../src/worker/pipeline'
import { call } from './api'
import { insertRow, seedEvent } from './retention'
import {
  type DeliveryRow,
  deliveryRows,
  newWebhookSetup,
  type Setup,
} from './rules'

/**
 * Helpers for the flow tests (KWIK-2174, KWIK-2175): the session API with the
 * preview feature on, rows of the flow tables, and the queues at a chosen time.
 */

export const flowsOn = { ...env, PREVIEW_FEATURES: 'flows' }

export type Owner = Pick<Setup, 'session' | 'productId'>

export type FlowJson = {
  id: string
  name: string
  status: string
  draft: { steps: { id: string }[] }
  tested_at: string | null
  revision: number
  live_version: number | null
  people_inside: number
}

export type Problem = { step_id: string | null; field: string; message: string }

/** One request below `/api/products/<id>/flows`. */
export function flowCall(
  owner: Owner,
  method: string,
  path = '',
  body?: unknown,
): Promise<Response> {
  return call(method, `/api/products/${owner.productId}/flows${path}`, {
    session: owner.session,
    env: flowsOn,
    body,
  })
}

export async function createFlowOk(
  owner: Owner,
  draft?: unknown,
  name = 'Cart reminder',
): Promise<FlowJson> {
  const response = await flowCall(owner, 'POST', '', { name, draft })
  if (response.status !== 201) {
    throw new Error(
      `create flow answered ${response.status}: ${await response.text()}`,
    )
  }
  return ((await response.json()) as { flow: FlowJson }).flow
}

export async function checkOk(owner: Owner, flowId: string) {
  const response = await flowCall(owner, 'GET', `/${flowId}/check`)
  expect(response.status).toBe(200)
  return (await response.json()) as {
    problems: Problem[]
    warnings: { step_id: string; message: string }[]
    revision: number
  }
}

export async function problemsOf(
  owner: Owner,
  draft: unknown,
): Promise<Problem[]> {
  const { id } = await createFlowOk(owner, draft)
  const { problems } = await checkOk(owner, id)
  // So a test can make as many as it likes.
  expect((await flowCall(owner, 'DELETE', `/${id}`)).status).toBe(200)
  return problems
}

export const wait = (id: string, seconds: number | null = 60) => ({
  id,
  type: 'wait',
  seconds,
})

export const end = (id: string) => ({ id, type: 'end' })

/** One row in `flow_versions`, `flow_runs`, `flow_run_steps` and `flow_holdouts`, as publishing and running a flow will write them. */
export async function seedRun(
  productId: string,
  flowId: string,
  userId: string,
): Promise<void> {
  const id = crypto.randomUUID()
  const now = Date.now()
  // The prune removes a run whose event is gone.
  await seedEvent(productId, `evt_${id}`, now, now, userId)
  await insertRow('flow_versions', {
    id: `version_${id}`,
    product_id: productId,
    flow_id: `${flowId}_${id}`,
    number: 1,
    definition: '{}',
    created_at: now,
  })
  await insertRow('flow_runs', {
    id: `run_${id}`,
    product_id: productId,
    flow_id: flowId,
    version_id: `version_${id}`,
    event_id: `evt_${id}`,
    user_id: userId,
    entry: 'once_at_a_time',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  await insertRow('flow_run_steps', {
    run_id: `run_${id}`,
    step_id: 's1',
    product_id: productId,
    user_id: userId,
    result: 'done',
    created_at: now,
  })
  await insertRow('flow_holdouts', {
    id: `hold_${id}`,
    product_id: productId,
    flow_id: flowId,
    event_id: `evt_${id}`,
    user_id: userId,
    created_at: now,
  })
}

export const minute = 60_000
export const hour = 60 * minute

/** No runs and no messages of any product. */
export async function clearRuns(): Promise<void> {
  await env.DB.batch(
    ['deliveries', 'flow_runs', 'flow_run_steps'].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  )
}

/** `newWebhookSetup` with flows on in the Worker's own env, and nothing of an earlier test left to tick. */
export async function newFlowSetup(): Promise<Setup> {
  await clearRuns()
  const setup = await newWebhookSetup()
  return { ...setup, env: { ...setup.env, PREVIEW_FEATURES: 'flows' } }
}

export const message = (id: string, channelId: string, text = id) => ({
  id,
  type: 'message',
  channel_id: channelId,
  message: { text },
})

/** A flow on `cart_abandoned` that ends with `order_paid`. */
export function flowOf(steps: unknown[], more: object = {}) {
  return {
    trigger: { event: 'cart_abandoned' },
    exit_events: ['order_paid'],
    steps,
    ...more,
  }
}

export async function publishOk(
  owner: Owner,
  flowId: string,
): Promise<FlowJson> {
  const response = await flowCall(owner, 'POST', `/${flowId}/publish`, {})
  if (response.status !== 200) {
    throw new Error(
      `publish answered ${response.status}: ${await response.text()}`,
    )
  }
  return ((await response.json()) as { flow: FlowJson }).flow
}

export async function liveFlow(
  owner: Owner,
  draft: unknown,
  name?: string,
): Promise<FlowJson> {
  return publishOk(owner, (await createFlowOk(owner, draft, name)).id)
}

/** Saves another draft and publishes it. */
export async function republish(owner: Owner, flowId: string, draft: unknown) {
  const response = await flowCall(owner, 'PATCH', `/${flowId}`, { draft })
  expect(response.status).toBe(200)
  return publishOk(owner, flowId)
}

export async function turnOff(
  owner: Owner,
  flowId: string,
  people?: 'stop' | 'finish',
): Promise<FlowJson> {
  const response = await flowCall(
    owner,
    'POST',
    `/${flowId}/turn-off`,
    people ? { people } : {},
  )
  expect(response.status).toBe(200)
  return ((await response.json()) as { flow: FlowJson }).flow
}

export async function flowStatus(owner: Owner, flowId: string) {
  const response = await flowCall(owner, 'GET', `/${flowId}`)
  return ((await response.json()) as { flow: FlowJson }).flow.status
}

export type RunRow = {
  id: string
  flow_id: string
  event_id: string
  user_id: string
  step_id: string | null
  due_at: number | null
  lease_until: number | null
  status: string
  exit_reason: string | null
}

export async function runRows(productId: string): Promise<RunRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM flow_runs WHERE product_id = ?1 ORDER BY created_at, id',
  )
    .bind(productId)
    .all<RunRow>()
  return results
}

export async function onlyRun(productId: string): Promise<RunRow> {
  const rows = await runRows(productId)
  expect(rows).toHaveLength(1)
  return rows[0] as RunRow
}

/** The steps passed in the product's runs, as `s1 done`. */
export async function stepsPassed(productId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    'SELECT step_id, result FROM flow_run_steps WHERE product_id = ?1 ORDER BY rowid',
  )
    .bind(productId)
    .all<{ step_id: string; result: string }>()
  return results.map((row) => `${row.step_id} ${row.result}`)
}

export type FlowDelivery = DeliveryRow & {
  flow_run_id: string | null
  flow_step_id: string | null
}

/** `s2 sent`, `s4 skipped no_address`: the product's flow messages, by step. */
export async function flowMessages(productId: string): Promise<string[]> {
  const rows = (await deliveryRows(productId)) as FlowDelivery[]
  return rows
    .filter((row) => row.flow_run_id !== null)
    .map((row) =>
      [row.flow_step_id, row.status, row.reason].filter(Boolean).join(' '),
    )
    .sort()
}

type QueueMessage =
  | EventMessage
  | FlowEventMessage
  | RunMessage
  | { type: 'delivery'; id: string }

/** One message of either queue, at `now`, as the Worker's consumers hand it on. */
export function handle(
  consumerEnv: Cloudflare.Env,
  body: unknown,
  now: number,
): Promise<void> {
  const item = body as QueueMessage
  switch (item.type) {
    case 'event':
      return processEvent(consumerEnv, item, now)
    case 'flow_event':
      return decideFlows(consumerEnv, item, now)
    case 'run':
      return advanceRun(consumerEnv, item.id, now)
    case 'delivery':
      return dispatch(consumerEnv, item.id, now)
  }
}

/** The events queue at `now`, until nothing is left on it. */
export async function pumpEvents(setup: Setup, now = Date.now()) {
  while (setup.queue.sent.length > 0) {
    for (const body of setup.queue.take()) await handle(setup.env, body, now)
  }
}

/** Both queues at `now`, until nothing is left on them. */
export async function pump(setup: Setup, now = Date.now()): Promise<void> {
  await pumpEvents(setup, now)
  for (const body of setup.sends.take()) await handle(setup.env, body, now)
}

/** One cron tick at `now`, and everything it published. */
export async function tickPump(setup: Setup, now: number) {
  const result = await tick(setup.env, now)
  await pump(setup, now)
  return result
}

/** The texts the receiver got, in order. */
export function textsSent(setup: Setup): string[] {
  return setup.receiver.received.map(
    ({ body }) => (JSON.parse(body) as { text: string }).text,
  )
}

/** Stands around one D1 call: it may throw before or after `run`. `sql` is the statement, or a batch's joined. */
type Around = <T>(run: () => Promise<T>, sql: string) => Promise<T>

/** `target` with every D1 call going through `around`. */
export function watchedDb(
  target: Cloudflare.Env,
  around: Around,
): Cloudflare.Env {
  const real = new WeakMap<
    object,
    { statement: D1PreparedStatement; sql: string }
  >()
  const wrap = (statement: D1PreparedStatement, sql: string) => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      first: (column?: string) =>
        around<unknown>(
          () =>
            column === undefined ? statement.first() : statement.first(column),
          sql,
        ),
      all: () => around(() => statement.all(), sql),
      run: () => around(() => statement.run(), sql),
      raw: () => around(() => statement.raw(), sql),
    } as unknown as D1PreparedStatement
    real.set(wrapped, { statement, sql })
    return wrapped
  }
  const DB = {
    prepare: (sql: string) => wrap(target.DB.prepare(sql), sql),
    batch: (statements: D1PreparedStatement[]) => {
      const known = statements.map((one) => {
        const found = real.get(one)
        if (!found) throw new Error('A statement of another database.')
        return found
      })
      return around(
        () => target.DB.batch(known.map((one) => one.statement)),
        known.map((one) => one.sql).join(';\n'),
      )
    },
  } as unknown as D1Database
  return { ...target, DB }
}
