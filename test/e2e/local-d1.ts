import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

const databases = new Map<string, DatabaseSync>()

/** The SQLite file behind the `catalyst` D1 of a dev server's state folder. */
function open(state: string): DatabaseSync {
  const known = databases.get(state)
  if (known) return known
  const folder = join(state, 'v3', 'd1', 'miniflare-D1DatabaseObject')
  const files = readdirSync(folder).filter(
    (name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite',
  )
  const [file] = files
  if (!file || files.length > 1) {
    throw new Error(`Expected one D1 in ${folder}, found ${files.length}`)
  }
  // The dev server writes to the same file: wait for its lock, do not fail.
  const database = new DatabaseSync(join(folder, file), { timeout: 10_000 })
  databases.set(state, database)
  return database
}

/**
 * One SQL statement on the D1 state of a dev server (port 5175 unless told).
 * It opens the file itself: `wrangler d1 execute --local` starts a process
 * and a second workerd for every statement, seconds each on a CI runner.
 */
export function d1(
  sql: string,
  state = '.wrangler/e2e-channels',
): Array<Record<string, SQLOutputValue>> {
  return open(state).prepare(sql).all()
}
