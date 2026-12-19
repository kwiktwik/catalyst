import type { Bindings } from '../env'
import { getDb } from './client'
import { meta } from './schema'

export async function readMeta(env: Bindings): Promise<Map<string, string>> {
  const rows = await getDb(env).select().from(meta)
  return new Map(rows.map((row) => [row.key, row.value]))
}
