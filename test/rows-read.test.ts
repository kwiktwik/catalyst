import { env } from 'cloudflare:test'
import { beforeAll, expect, it } from 'vitest'
import { getChannel } from '../src/worker/channels'
import {
  eventsPerPage,
  listEvents,
  readEvent,
} from '../src/worker/services/events'
import { listMessages } from '../src/worker/services/messages'
import {
  latestEventsOf,
  listPeople,
  readTimeline,
} from '../src/worker/services/people'
import { unsubscribedAt } from '../src/worker/suppressions'
import { newIngest } from './ingest'

/**
 * KWIK-2578: reads of one page or one person must not walk the whole product.
 * SQLite has no statistics here (nothing runs `ANALYZE`), so the shape of a
 * query decides its index; this counts the rows D1 says it read.
 */

/** Events, messages, runs, steps and profiles of the product, each. */
const size = 4000
/** A page of 50 with all that belongs to it. A walk of half the product is 2,000. */
const most = 900

/** Everything of the person `u_7`: 10 events, messages, runs and steps. */
const person = 'u_7'
/** Has more than two pages of events and messages, at times shared by seven rows. */
const busy = 'u_busy'
const busyRows = 130

let productId: string
let rowsRead = 0

/** `env` with a database that adds up `rows_read`. */
function countingEnv(): Cloudflare.Env {
  const real = new WeakMap<object, D1PreparedStatement>()
  const add = <T extends D1Result>(result: T): T => {
    rowsRead += result.meta.rows_read
    return result
  }
  const wrap = (statement: D1PreparedStatement) => {
    const all = async () => add(await statement.all())
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all,
      first: async () => (await all()).results[0] ?? null,
      // Drizzle reads with `raw`, which tells no count: asked twice, counted once.
      raw: async () => {
        await all()
        return statement.raw()
      },
    } as unknown as D1PreparedStatement
    real.set(wrapped, statement)
    return wrapped
  }
  const DB = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) =>
      (await env.DB.batch(statements.map((one) => real.get(one) ?? one))).map(
        add,
      ),
  } as unknown as D1Database
  return { ...env, DB }
}

const counted = countingEnv()

async function rowsOf(read: () => Promise<unknown>): Promise<number> {
  rowsRead = 0
  await read()
  return rowsRead
}

beforeAll(async () => {
  productId = (await newIngest()).productId
  const outcomes = JSON.stringify([{ result: 'matched', rule_id: 'r_1' }])
  const many = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${size - 1})`
  const few = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${busyRows - 1})`
  const run = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(sql).bind(productId, ...values)
  await env.DB.batch([
    run(`${many} INSERT INTO profiles (product_id, user_id, traits, created_at, updated_at)
      SELECT ?1, 'u_' || i, '{}', 1, 1000 + i / 7 FROM n`),
    run(
      `${many} INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties, outcomes)
      SELECT ?1, 'e_' || i, 'opened', 'u_' || (i % 400), 1, 1000 + i / 7, '{}', ?2 FROM n`,
      outcomes,
    ),
    run(`${many} INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, provider_address, created_at, updated_at)
      SELECT 'd_' || i, ?1, 'r_1', 'e_' || i, 'u_' || (i % 400), 'c_1', 'sent', 'u' || (i % 400) || '@example.com', 1000 + i / 7, 1 FROM n`),
    run(
      `INSERT INTO flow_versions (id, product_id, flow_id, number, definition, created_at)
      VALUES ('v_1', ?1, 'f_1', 1, ?2, 1)`,
      JSON.stringify({ steps: [{ id: 's1', type: 'wait', seconds: 60 }] }),
    ),
    run(`${many} INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry, status, created_at, updated_at)
      SELECT 'run_' || i, ?1, 'f_1', 'v_1', 'e_' || i, 'u_' || (i % 400), 'every_time', 'finished', 1000 + i / 7, 1000 + i / 7 FROM n`),
    run(`${many} INSERT INTO flow_run_steps (run_id, step_id, product_id, user_id, result, created_at)
      SELECT 'run_' || i, 's1', ?1, 'u_' || (i % 400), 'done', 1000 + i / 7 FROM n`),
    run(
      `${few} INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties, outcomes)
      SELECT ?1, 'b_' || i, 'opened', ?2, 1, 1000 + i / 7, '{}', '[]' FROM n`,
      busy,
    ),
    run(
      `${few} INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, created_at, updated_at)
      SELECT 'bd_' || i, ?1, 'r_1', 'b_' || i, ?2, 'c_1', 'sent', 1000 + i / 7, 1 FROM n`,
      busy,
    ),
  ])
})

const middle = 1000 + Math.floor(size / 14)
const at = (ms: number) => new Date(ms).toISOString()

const reads: Record<string, () => Promise<unknown>> = {
  "a person's timeline": () =>
    readTimeline(counted, productId, person, undefined),
  "a person's latest events": () => latestEventsOf(counted, productId, person),
  'the events list': () => listEvents(counted, productId, {}),
  'more events': () =>
    listEvents(counted, productId, { before: `${middle}.x` }),
  'more events of one name': () =>
    listEvents(counted, productId, { name: 'opened', before: `${middle}.x` }),
  "a person's events": () =>
    listEvents(counted, productId, { user_id: person }),
  "more of a person's events": () =>
    listEvents(counted, productId, { user_id: person, before: `${middle}.x` }),
  'one event': () => readEvent(counted, productId, 'e_9'),
  'more messages': () =>
    listMessages(counted, productId, { before: `${middle}.x` }),
  "a person's messages": () =>
    listMessages(counted, productId, { user_id: person }),
  "more of a person's messages": () =>
    listMessages(counted, productId, {
      user_id: person,
      before: `${middle}.x`,
    }),
  "a person's messages between two dates": () =>
    listMessages(counted, productId, {
      user_id: person,
      from: at(1000),
      to: at(middle),
    }),
  'more people': () =>
    listPeople(counted, productId, { before: `${middle}.x` }),
}

it.each(Object.entries(reads))(
  '%s: reads a page, not the product',
  async (_, read) => {
    const rows = await rowsOf(read)
    expect(rows).toBeGreaterThan(0)
    expect(rows).toBeLessThan(most)
  },
)

it('a test send reads the messages to that address, not all', async () => {
  const email = getChannel('email_resend')
  if (!email) throw new Error('No email channel kind.')
  const rows = await rowsOf(() =>
    unsubscribedAt(counted, productId, email, 'u7@example.com'),
  )
  // Finding who has the address reads every profile, once.
  expect(rows).toBeGreaterThan(size - 1)
  expect(rows).toBeLessThan(size + most)
})

/** Every page after the other, as ids. */
async function pages(
  read: (before?: string) => Promise<{ ids: string[]; next: string | null }>,
) {
  const seen: string[] = []
  let before: string | undefined
  do {
    const { ids, next } = await read(before)
    seen.push(...ids)
    before = next ?? undefined
  } while (before)
  return seen
}

it('pages that end between rows of one time skip none and repeat none', async () => {
  // As the lists promise it: newest first, then by id, both down.
  const inOrder = (prefix: string) =>
    Array.from({ length: busyRows }, (_, i) => i)
      .sort(
        (a, b) =>
          Math.floor(b / 7) - Math.floor(a / 7) ||
          (`${prefix}${a}` < `${prefix}${b}` ? 1 : -1),
      )
      .map((i) => `${prefix}${i}`)
  expect(eventsPerPage % 7).not.toBe(0)
  expect(
    await pages(async (before) => {
      const page = await listEvents(env, productId, { user_id: busy, before })
      return { ids: page.events.map((e) => e.event_id), next: page.next_before }
    }),
  ).toEqual(inOrder('b_'))
  expect(
    await pages(async (before) => {
      const page = await listMessages(env, productId, { user_id: busy, before })
      return { ids: page.deliveries.map((d) => d.id), next: page.next_before }
    }),
  ).toEqual(inOrder('bd_'))
})
