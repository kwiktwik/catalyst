import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  fail,
  isAuthFailure,
  isMissingWorker,
  parseJsonOutput,
  pendingSecretsPath,
  readConfig,
  runWrangler,
  signInBinding,
  writeDatabaseId,
  writeKvNamespace,
} from './cf.mjs'

/**
 * Dead-letter queues first, then producer queues. Names come from the config.
 * @param {{ queues?: { producers?: { queue?: string }[], consumers?: { dead_letter_queue?: string }[] } }} config
 */
function queueNames(config) {
  const ordered = []
  const seen = new Set()
  const add = (name) => {
    if (!name || seen.has(name)) return
    seen.add(name)
    ordered.push(name)
  }
  for (const consumer of config.queues?.consumers ?? []) {
    add(consumer.dead_letter_queue)
  }
  for (const producer of config.queues?.producers ?? []) {
    add(producer.queue)
  }
  return ordered
}

/**
 * @param {string} output
 */
function queueIsMissing(output) {
  return /Queue "[^"]+" does not exist/i.test(output)
}

/**
 * @param {unknown} row
 */
function rowId(row) {
  if (!row || typeof row !== 'object') return null
  const record = /** @type {Record<string, unknown>} */ (row)
  const id = record.uuid ?? record.database_id ?? record.id
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * @param {unknown} row
 */
function rowName(row) {
  if (!row || typeof row !== 'object') return null
  const record = /** @type {Record<string, unknown>} */ (row)
  return typeof record.name === 'string' ? record.name : null
}

function readPending() {
  if (!existsSync(pendingSecretsPath)) return {}
  const parsed = JSON.parse(readFileSync(pendingSecretsPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(`${pendingSecretsPath} is not a JSON object.`)
  }
  return parsed
}

/**
 * @param {Record<string, string>} secrets
 */
function writePending(secrets) {
  mkdirSync(dirname(pendingSecretsPath), { recursive: true })
  writeFileSync(pendingSecretsPath, `${JSON.stringify(secrets, null, 2)}\n`)
}

/**
 * @param {string} secretName
 */
function ensureSecret(secretName) {
  const pending = readPending()
  const listed = runWrangler(['secret', 'list', '--format', 'json'])
  if (isAuthFailure(listed.output)) {
    fail(
      `Cloudflare rejected the API token while listing secrets.\n${listed.output}`,
    )
  }
  if (isMissingWorker(listed.output)) {
    if (
      typeof pending[secretName] === 'string' &&
      pending[secretName].length > 0
    ) {
      return false
    }
    const key = randomBytes(32).toString('base64')
    writePending({ ...pending, [secretName]: key })
    console.log(
      `The Worker has never been deployed, so the secret was not uploaded. ${secretName} is in .bootstrap/secrets.json and the first \`pnpm run deploy\` sends it. Keep a copy in the team's password manager. Losing it makes every stored channel credential unreadable. This script does not rotate it.`,
    )
    console.log(key)
    return true
  }
  if (listed.status !== 0) {
    fail(`Could not list Worker secrets.\n${listed.output}`)
  }
  const secrets = parseJsonOutput(listed.output)
  if (!Array.isArray(secrets)) {
    fail(`Secret list was not a JSON array.\n${listed.output}`)
  }
  const present = secrets.some(
    (secret) =>
      secret &&
      typeof secret === 'object' &&
      /** @type {{ name?: unknown }} */ (secret).name === secretName,
  )
  if (present) return false

  const key =
    typeof pending[secretName] === 'string' && pending[secretName].length > 0
      ? pending[secretName]
      : randomBytes(32).toString('base64')
  const put = runWrangler(['secret', 'put', secretName], { input: `${key}\n` })
  if (put.status === 0) {
    console.log(
      `Set ${secretName}. Keep a copy in the team's password manager. Losing it makes every stored channel credential unreadable. This script does not rotate it.`,
    )
    console.log(key)
    return true
  }
  if (isAuthFailure(put.output)) {
    fail(
      `Cloudflare rejected the API token while setting the secret.\n${put.output}`,
    )
  }
  writePending({ ...pending, [secretName]: key })
  console.log(
    `Wrangler could not store ${secretName} on the Worker yet. It is in .bootstrap/secrets.json and the first \`pnpm run deploy\` sends it. Keep a copy in the team's password manager.`,
  )
  console.log(key)
  return true
}

/**
 * @param {{ binding?: string, database_name?: string, database_id?: string }} database
 */
function ensureDatabase(database) {
  const name = database.database_name
  if (!name) fail('wrangler.jsonc has a D1 binding with no database_name.')
  const listed = runWrangler(['d1', 'list', '--json'])
  if (isAuthFailure(listed.output) || listed.status !== 0) {
    fail(`Could not list D1 databases. Nothing was created.\n${listed.output}`)
  }
  const rows = parseJsonOutput(listed.output)
  if (!Array.isArray(rows)) {
    fail(`D1 list was not a JSON array.\n${listed.output}`)
  }
  let id = null
  for (const row of rows) {
    if (rowName(row) === name) {
      id = rowId(row)
      break
    }
  }
  let created = false
  if (!id) {
    const made = runWrangler(['d1', 'create', name])
    process.stdout.write(made.output)
    if (made.status !== 0) {
      fail(`Could not create D1 database "${name}".`)
    }
    const again = runWrangler(['d1', 'list', '--json'])
    if (again.status !== 0) {
      fail(`Created "${name}" but could not read its id.\n${again.output}`)
    }
    const refreshed = parseJsonOutput(again.output)
    if (Array.isArray(refreshed)) {
      for (const row of refreshed) {
        if (rowName(row) === name) id = rowId(row)
      }
    }
    created = true
  }
  if (!id) fail(`D1 database "${name}" has no id in the list.`)
  const wrote = writeDatabaseId(name, id)
  if (wrote) {
    console.log(`Wrote database_id ${id} for ${name} into wrangler.jsonc.`)
  }
  return created || wrote
}

/**
 * The KV namespace of browser sign-in for agents. An id in the config is kept:
 * a new namespace would sign every agent out.
 * @param {{ name: string, kv_namespaces?: { binding?: string, id?: string }[] }} config
 */
function ensureSignIn(config) {
  const title = `${config.name}-oauth`
  const listed = runWrangler(['kv', 'namespace', 'list'])
  if (isAuthFailure(listed.output) || listed.status !== 0) {
    fail(`Could not list KV namespaces. None was created.\n${listed.output}`)
  }
  const rows = parseJsonOutput(listed.output)
  if (!Array.isArray(rows)) {
    fail(`KV namespace list was not a JSON array.\n${listed.output}`)
  }
  const inConfig = config.kv_namespaces?.find(
    (one) => one.binding === signInBinding,
  )?.id
  if (inConfig && rows.some((row) => rowId(row) === inConfig)) return false
  const find = (/** @type {unknown[]} */ all) =>
    rowId(
      all.find(
        (row) =>
          row &&
          typeof row === 'object' &&
          /** @type {{ title?: unknown }} */ (row).title === title,
      ),
    )
  let id = find(rows)
  let created = false
  if (!id) {
    const made = runWrangler(['kv', 'namespace', 'create', title])
    process.stdout.write(made.output)
    if (made.status !== 0) fail(`Could not create KV namespace "${title}".`)
    const again = runWrangler(['kv', 'namespace', 'list'])
    if (again.status !== 0) {
      fail(`Created "${title}" but could not read its id.\n${again.output}`)
    }
    const refreshed = parseJsonOutput(again.output)
    if (Array.isArray(refreshed)) id = find(refreshed)
    created = true
  }
  if (!id) fail(`KV namespace "${title}" has no id in the list.`)
  const wrote = writeKvNamespace(id)
  if (wrote) {
    console.log(
      `Wrote KV namespace ${id} (${signInBinding}) into wrangler.jsonc. Commit it: agents can sign in with the browser after the next deploy.`,
    )
  }
  return created || wrote
}

/**
 * @param {string[]} names
 */
function ensureQueues(names) {
  let changed = false
  for (const name of names) {
    const info = runWrangler(['queues', 'info', name])
    if (info.status === 0) continue
    if (queueIsMissing(info.output)) {
      const made = runWrangler(['queues', 'create', name])
      process.stdout.write(made.output)
      if (made.status !== 0) fail(`Could not create queue "${name}".`)
      changed = true
      continue
    }
    fail(
      `Could not read queue "${name}". Nothing else was created.\n${info.output}`,
    )
  }
  return changed
}

const config = readConfig()
if (!config.name) fail('wrangler.jsonc has no Worker name.')
const databases = config.d1_databases ?? []
if (databases.length === 0) fail('wrangler.jsonc has no D1 database.')
const names = queueNames(config)
if (names.length === 0) fail('wrangler.jsonc has no queues.')
const required = config.secrets?.required ?? []
if (required.length === 0) fail('wrangler.jsonc has no required secret.')

let changed = false
for (const database of databases) {
  if (ensureDatabase(database)) changed = true
}
if (ensureQueues(names)) changed = true
if (ensureSignIn(config)) changed = true
for (const secretName of required) {
  if (ensureSecret(secretName)) changed = true
}

if (changed) console.log('Bootstrap finished.')
else console.log('Nothing to change.')
