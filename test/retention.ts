import { env } from 'cloudflare:test'
import { is } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import * as schema from '../src/worker/db/schema'

/** Helpers for the retention and deletion tests (KWIK-1734): rows written to and read from D1 directly. */

/**
 * Every table that holds rows of a product and the column with the product's
 * id, read from the Drizzle schema: a table added there later is counted
 * without a change here.
 */
export const productTables: Array<{ table: string; column: string }> =
  Object.values(schema)
    .filter((value) => is(value, SQLiteTable))
    .map((table) => getTableConfig(table))
    .flatMap(({ name, columns }) => {
      if (name === 'products') return [{ table: name, column: 'id' }]
      return columns.some((column) => column.name === 'product_id')
        ? [{ table: name, column: 'product_id' }]
        : []
    })

type Row = Record<string, unknown>

/** Every row of one product, by table. */
export async function productRows(
  productId: string,
): Promise<Record<string, Row[]>> {
  const results = await env.DB.batch<Row>(
    productTables.map(({ table, column }) =>
      env.DB.prepare(
        `SELECT * FROM ${table} WHERE ${column} = ?1 ORDER BY rowid`,
      ).bind(productId),
    ),
  )
  return Object.fromEntries(
    productTables.map(({ table }, i) => [table, results[i]?.results ?? []]),
  )
}

/** The number of rows of one product, by table. */
export async function productCounts(
  productId: string,
): Promise<Record<string, number>> {
  return Object.fromEntries(
    Object.entries(await productRows(productId)).map(([table, rows]) => [
      table,
      rows.length,
    ]),
  )
}

/** For `env.DB.batch`, when a test needs many rows. */
export function rowInsert(
  table: string,
  values: Record<string, string | number | null>,
): D1PreparedStatement {
  const columns = Object.keys(values)
  return env.DB.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `?${i + 1}`).join(', ')})`,
  ).bind(...Object.values(values))
}

export async function insertRow(
  table: string,
  values: Record<string, string | number | null>,
): Promise<void> {
  await rowInsert(table, values).run()
}

/** An `events` row received at `receivedAt`. */
export function seedEvent(
  productId: string,
  eventId: string,
  receivedAt: number,
  occurredAt = receivedAt,
  userId = 'u_1',
): Promise<void> {
  return insertRow('events', {
    product_id: productId,
    event_id: eventId,
    name: 'signed_up',
    user_id: userId,
    occurred_at: occurredAt,
    received_at: receivedAt,
    properties: '{}',
  })
}

/** A `deliveries` row last changed at `updatedAt`, for the event `eventId`. */
export function seedDelivery(
  productId: string,
  id: string,
  status: string,
  updatedAt: number,
  { eventId = `evt_of_${id}`, createdAt = updatedAt } = {},
): Promise<void> {
  return insertRow('deliveries', {
    id,
    product_id: productId,
    rule_id: 'rule_seeded',
    event_id: eventId,
    user_id: 'u_1',
    channel_id: 'ch_seeded',
    status,
    due_at: updatedAt,
    attempts: status === 'scheduled' ? 0 : 1,
    created_at: createdAt,
    updated_at: updatedAt,
  })
}

/** The ids left in one table for the product, sorted. */
export async function idsLeft(
  table: 'events' | 'deliveries',
  productId: string,
): Promise<string[]> {
  const column = table === 'events' ? 'event_id' : 'id'
  const { results } = await env.DB.prepare(
    `SELECT ${column} AS id FROM ${table} WHERE product_id = ?1 ORDER BY 1`,
  )
    .bind(productId)
    .all<{ id: string }>()
  return results.map((row) => row.id)
}
