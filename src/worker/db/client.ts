import { drizzle } from 'drizzle-orm/d1'
import type { Bindings } from '../env'
import * as schema from './schema'

export function getDb(env: Bindings) {
  return drizzle(env.DB, { schema })
}

/** A D1 batch takes the Drizzle statements and the plain ones only apart. */
export function plain(
  env: Bindings,
  query: { toSQL(): { sql: string; params: unknown[] } },
): D1PreparedStatement {
  const { sql: text, params } = query.toSQL()
  return env.DB.prepare(text).bind(...params)
}
