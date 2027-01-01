import { env } from 'cloudflare:test'
import { beforeEach, expect, it } from 'vitest'
import { prune } from '../src/worker/pipeline/prune'
import { rowInsert } from './retention'

/**
 * KWIK-2582: the prune steps through an index to find rows of missing products,
 * and reads the runs without an event in one pass. Both must remove the rows
 * that the plain queries below, used before, removed.
 */

const now = Date.UTC(2026, 11, 22, 3, 0, 0)
const at = now - 24 * 60 * 60 * 1000

/** Ids in the order of the index: missing products before, between and after the others. */
const live = ['b_live', 'e_live', 'h_live_empty']
const deleted = ['c_deleted']
const missing = ['a_missing', 'd_missing', 'z_missing']
const tiny = Array.from({ length: 9 }, (_, i) => `f_tiny_${i}`)
const everyProduct = [...live, ...deleted, ...missing, ...tiny]

type Row = Record<string, string | number | null>

const flowRun = (product: string, i: number): Row => ({
  id: `run_${product}_${i}`,
  product_id: product,
  flow_id: 'flow',
  version_id: 'v1',
  // Against the order of the rows, so the index and the table disagree.
  event_id: `evt_${99 - i}`,
  user_id: `u_${i}`,
  entry: 'every_time',
  status: 'finished',
  created_at: at,
  updated_at: at,
})

/** Row `i` of a product in every table with no foreign key to `products`. */
const looseRows: Record<string, (product: string, i: number) => Row | null> = {
  address_suppressions: (product, i) => ({
    product_id: product,
    medium: 'email',
    address: `${i}@example.com`,
    created_at: at,
  }),
  bounced_addresses: (product, i) => ({
    product_id: product,
    medium: 'email',
    address: `${i}@example.com`,
    reason: 'No such mailbox.',
    bounced_at: at,
  }),
  provider_resumes: (product, i) => ({
    product_id: product,
    medium: 'email',
    user_id: `u_${i}`,
    at,
  }),
  user_merges: (product, i) => ({
    id: `mrg_${product}_${i}`,
    product_id: product,
    user_id: `u_${i}`,
    into_user_id: 'u',
    merged_at: at,
    finished_at: at,
  }),
  message_event_urls: (product, i) =>
    i > 0
      ? null
      : {
          product_id: product,
          url: 'https://example.com',
          secret: 's',
          created_at: at,
          updated_at: at,
        },
  message_events: (product, i) => ({
    id: `mev_${product}_${i}`,
    product_id: product,
    type: 'sent',
    at,
    delivery_id: 'd',
    rule_id: 'r',
    event_id: 'e',
    user_id: 'u',
    due_at: at,
  }),
  message_event_log: (product, i) => ({
    // The same number in every seed, and none the trigger's copies get.
    seq: -10_000 + everyProduct.indexOf(product) * 100 + i,
    product_id: product,
    stored_at: at,
    id: `mev_kept_${product}_${i}`,
    type: 'sent',
    at,
    delivery_id: 'd',
    rule_id: 'r',
    event_id: 'e',
    user_id: 'u',
  }),
  message_caps: (product, i) => ({
    product_id: product,
    medium: `medium_${i}`,
    messages: 1,
    days: 1,
    updated_at: at,
  }),
  channel_tries: (product, i) => ({
    product_id: product,
    channel_id: `ch_${i}`,
    span: 60_000,
    start: now,
    tries: 1,
  }),
  agent_keys: (product, i) => ({
    id: `key_${product}_${i}`,
    product_id: product,
    name: 'n',
    key_hash: `${product}_${i}`,
    last4: '0000',
    access: 'read',
    created_at: at,
  }),
  product_moves: (product, i) =>
    i > 0
      ? null
      : {
          id: `mov_${product}`,
          product_id: product,
          to_account_id: 'acc',
          created_at: at,
          expires_at: now + 1,
        },
  approvals: (product, i) => ({
    id: `app_${product}_${i}`,
    product_id: product,
    agent_key_id: 'k',
    action: 'a',
    status: 'pending',
    created_at: at,
    expires_at: now,
  }),
  changes: (product, i) => ({
    id: `chg_${product}_${i}`,
    product_id: product,
    actor_type: 'person',
    actor_id: 'a',
    action: 'edited',
    target_type: 'rule',
    created_at: at,
  }),
  flow_runs: flowRun,
  flow_run_steps: (product, i) => ({
    run_id: `run_${product}_${Math.floor(i / 2)}`,
    step_id: `s${i % 2}`,
    product_id: product,
    user_id: 'u',
    result: 'done',
    created_at: at,
  }),
  flow_holdouts: (product, i) => ({
    id: `hold_${product}_${i}`,
    product_id: product,
    flow_id: `flow_${product}`,
    event_id: `evt_${i}`,
    user_id: 'u',
    created_at: at,
  }),
  flow_versions: (product, i) => ({
    id: `ver_${product}_${i}`,
    product_id: product,
    flow_id: `flow_${product}`,
    number: i,
    definition: '{}',
    created_at: at,
  }),
  flows: (product, i) => ({
    id: `flow_${product}_${i}`,
    product_id: product,
    name: 'n',
    status: 'on',
    draft: '{}',
    created_at: at,
    updated_at: at,
  }),
}

const looseTables = Object.keys(looseRows)

/** The old queries read these by row, not by product: at the cap, other rows go first. */
const otherOrder = [
  'address_suppressions',
  'bounced_addresses',
  'provider_resumes',
  'user_merges',
]

async function clear() {
  await env.DB.batch(
    [...looseTables, 'events', 'products'].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  )
}

beforeEach(clear)

async function seed() {
  await clear()
  const rows: D1PreparedStatement[] = []
  await env.DB.prepare(
    "INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES ('acc', 'a@example.com', 1)",
  ).run()
  for (const id of [...live, ...deleted]) {
    rows.push(
      rowInsert('products', {
        id,
        account_id: 'acc',
        name: id,
        created_at: at,
        updated_at: at,
        deleted_at: deleted.includes(id) ? at : null,
      }),
    )
  }
  // Rows of all products mixed, as they are written.
  for (let i = 0; i < 8; i++) {
    for (const product of ['e_live', ...missing, 'b_live', ...deleted]) {
      for (const table of looseTables) {
        const row = looseRows[table]?.(product, i)
        if (row) rows.push(rowInsert(table, row))
      }
      // In a live product, one run in two still has its event.
      if (live.includes(product) && i % 2 === 0) {
        rows.push(
          rowInsert('events', {
            product_id: product,
            event_id: `evt_${99 - i}`,
            name: 'n',
            user_id: 'u',
            occurred_at: at,
            received_at: at,
            properties: '{}',
          }),
        )
      }
    }
    for (const product of i === 0 ? tiny : []) {
      for (const table of looseTables) {
        const row = looseRows[table]?.(product, 0)
        if (row) rows.push(rowInsert(table, row))
      }
    }
  }
  await env.DB.batch([
    ...rows,
    // The copies the trigger made have the time of the clock.
    env.DB.prepare(
      "DELETE FROM message_event_log WHERE id NOT LIKE 'mev_kept_%'",
    ),
  ])
}

const missingBefore = (table: string) =>
  `DELETE FROM ${table} WHERE rowid IN (SELECT t.rowid FROM ${table} t
    WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.id = t.product_id) LIMIT ?1)`

const stepsBefore = `DELETE FROM flow_run_steps WHERE rowid IN (
  SELECT s.rowid FROM flow_runs run CROSS JOIN flow_run_steps s ON s.run_id = run.id
  WHERE run.rowid IN (
    SELECT r.rowid FROM flow_runs r WHERE NOT EXISTS (
      SELECT 1 FROM events e WHERE e.product_id = r.product_id AND e.event_id = r.event_id
    )
  ) LIMIT ?1)`

/** `env` that hands every statement of the prune to `seen`, which may answer another one. */
function envThat(seen: (sql: string) => string) {
  const prepare = (sql: string) => env.DB.prepare(seen(sql))
  const DB = new Proxy(env.DB, {
    get: (db, key) => {
      if (key === 'prepare') return prepare
      const value = Reflect.get(db, key)
      return typeof value === 'function' ? value.bind(db) : value
    },
  })
  return { ...env, DB }
}

const missingTable = (sql: string) =>
  /^DELETE FROM (\w+) WHERE rowid IN \(WITH RECURSIVE ids/.exec(sql)?.[1]

const isStepsWithoutEvent = (sql: string) =>
  sql.startsWith('DELETE FROM flow_run_steps') && sql.includes('FROM events e')

type Night = {
  removed: Record<string, number>
  left: Record<string, unknown[]>
}

/** Prunes the same data night after night until nothing is left to remove. */
async function nights(
  bindings: typeof env,
  limits: { batchRows: number; rowsPerTable: number },
): Promise<Night[]> {
  await seed()
  const result: Night[] = []
  for (let night = 0; night < 50; night++) {
    const removed = await prune(bindings, now, limits)
    const tables = await env.DB.batch(
      looseTables.map((table) =>
        env.DB.prepare(
          `SELECT rowid AS row_id, * FROM ${table} ORDER BY rowid`,
        ),
      ),
    )
    const left = Object.fromEntries(
      looseTables.map((table, i) => [table, tables[i]?.results ?? []]),
    )
    result.push({ removed, left })
    if (Object.values(removed).every((rows) => rows === 0)) return result
  }
  throw new Error('The prune never came to an end.')
}

it.each([
  { batchRows: 1000, rowsPerTable: 100_000 },
  { batchRows: 3, rowsPerTable: 100_000 },
  { batchRows: 3, rowsPerTable: 7 },
  { batchRows: 4, rowsPerTable: 4 },
])(
  'removes the same rows, night by night, as the queries before: %o',
  async (limits) => {
    const replaced = new Set<string>()
    const before = await nights(
      envThat((sql) => {
        const table = missingTable(sql)
        if (table) {
          replaced.add(table)
          return missingBefore(table)
        }
        if (!isStepsWithoutEvent(sql)) return sql
        replaced.add('steps')
        return stepsBefore
      }),
      limits,
    )
    expect([...replaced].sort()).toEqual([...looseTables, 'steps'].sort())

    const after = await nights(env, limits)

    expect(after.map((night) => night.removed)).toEqual(
      before.map((night) => night.removed),
    )
    for (const table of looseTables) {
      const rows = (all: Night[]) => all.map((night) => night.left[table])
      if (otherOrder.includes(table)) {
        expect(rows(after).at(-1), table).toEqual(rows(before).at(-1))
      } else {
        expect(rows(after), table).toEqual(rows(before))
      }
      // Only rows of the products that are there, and not deleted, are left.
      const products = (rows(after).at(-1) as { product_id: string }[]).map(
        (row) => row.product_id,
      )
      expect([...new Set(products)].sort(), table).toEqual(['b_live', 'e_live'])
    }
    if (limits.rowsPerTable < 10) expect(after.length).toBeGreaterThan(3)
  },
  30_000,
)

it('finds the rows of missing products through an index in every table', async () => {
  const statements: string[] = []
  await prune(
    envThat((sql) => {
      if (missingTable(sql)) statements.push(sql)
      return sql
    }),
    now,
  )
  expect(statements.map(missingTable).sort()).toEqual([...looseTables].sort())
  for (const sql of statements) {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(1)
      .all<{ detail: string }>()
    const plan = results.map((row) => row.detail)
    // Without an index that starts with `product_id`, SQLite reads the whole table for every
    // product, or builds an index for the one statement.
    expect(
      plan.filter((step) => /^SEARCH (?!p ).*product_id[=>]/.test(step)),
      sql,
    ).toEqual([
      expect.stringMatching(/ USING COVERING INDEX .*\(product_id>\?\)$/),
      expect.stringMatching(/ USING COVERING INDEX .*\(product_id=\?\)$/),
    ])
    expect(plan.join('\n'), sql).not.toContain('AUTOMATIC')
    // Each batch stops at its last row instead of listing every product first.
    expect(plan, sql).toContain('CO-ROUTINE ids')
  }
})
