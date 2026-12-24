import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repo root. Scripts read every Cloudflare name from wrangler.jsonc. */
export const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export const configPath = join(root, 'wrangler.jsonc')

export const pendingSecretsPath = join(root, '.bootstrap', 'secrets.json')

/**
 * Strip JSONC comments without touching `//` or `/*` inside strings.
 * @param {string} text
 */
export function stripJsonc(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const next = text[i + 1]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === '/' && next === '/') {
      i += 1
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1
      continue
    }
    if (char === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/'))
        i += 1
      i += 1
      continue
    }
    out += char
  }
  return out
}

export function readConfigText() {
  return readFileSync(configPath, 'utf8')
}

export function readConfig() {
  return JSON.parse(stripJsonc(readConfigText()))
}

/**
 * @param {string} output
 */
export function parseJsonOutput(output) {
  const starts = []
  for (let i = 0; i < output.length; i++) {
    const char = output[i]
    if ((char === '[' || char === '{') && (i === 0 || output[i - 1] === '\n')) {
      starts.push(i)
    }
  }
  if (starts.length === 0) {
    const start = output.search(/[[{]/)
    if (start >= 0) starts.push(start)
  }
  for (const start of starts) {
    const slice = output.slice(start)
    const end = slice.lastIndexOf(slice[0] === '[' ? ']' : '}')
    if (end < 0) continue
    try {
      return JSON.parse(slice.slice(0, end + 1))
    } catch {
      // A log line can start with "[". Try the next JSON value.
    }
  }
  throw new Error(`Wrangler did not print JSON.\n${output}`)
}

/**
 * @param {string} output
 */
export function isAuthFailure(output) {
  return /authentication error|not authenticated|invalid access token|invalid api token|not authorized|do not have permission|code:\s*10000|error code:\s*9109/i.test(
    output,
  )
}

/**
 * @param {string} output
 */
export function isMissingWorker(output) {
  return /Worker "[^"]+" not found/i.test(output)
}

/**
 * @param {string} message
 */
export function fail(message) {
  console.error(message)
  process.exit(1)
}

/**
 * The environment Wrangler runs with.
 * Account id comes from the environment, or from wrangler.jsonc when that is empty.
 * Production calls drop CLOUDFLARE_API_TOKEN and use the Wrangler login, same as the
 * other workers. Jugnu injects the preprod token into every agent run; leaving it set
 * hides that login. Cloudflare Workers Builds (`WORKERS_CI` set) keeps its own build
 * token because the build has no login.
 * @param {NodeJS.ProcessEnv} base
 * @param {{ account_id?: string }} config
 */
export function wranglerEnv(base, config) {
  const env = { ...base }
  if (!env.CI) env.CI = '1'
  if (!env.WORKERS_CI) delete env.CLOUDFLARE_API_TOKEN
  if (!env.CLOUDFLARE_ACCOUNT_ID && config.account_id) {
    env.CLOUDFLARE_ACCOUNT_ID = config.account_id
  }
  return env
}

/**
 * Run Wrangler with `wranglerEnv`.
 * @param {string[]} args
 * @param {{ input?: string, config?: { account_id?: string } }} [options]
 */
export function runWrangler(args, options = {}) {
  const config = options.config ?? readConfig()
  const env = wranglerEnv(process.env, config)
  const result = spawnSync('pnpm', ['exec', 'wrangler', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    input: options.input,
    maxBuffer: 10 * 1024 * 1024,
  })
  if (result.error) {
    return {
      status: 1,
      output: `${result.error.message}\n`,
    }
  }
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

/**
 * Replace the database_id that belongs to `databaseName`. Comments stay put.
 * @param {string} text
 * @param {string} databaseName
 * @param {string} databaseId
 */
export function withDatabaseId(text, databaseName, databaseId) {
  const nameAt = text.indexOf(`"database_name": "${databaseName}"`)
  if (nameAt < 0) {
    throw new Error(`wrangler.jsonc has no database_name "${databaseName}".`)
  }
  const after = text.slice(nameAt)
  const match = /"database_id"\s*:\s*"([^"]*)"/.exec(after)
  if (!match) {
    throw new Error(
      `wrangler.jsonc has no database_id next to "${databaseName}".`,
    )
  }
  if (match[1] === databaseId) return { text, changed: false }
  const replaced = `"database_id": "${databaseId}"`
  const next =
    text.slice(0, nameAt) +
    after.slice(0, match.index) +
    replaced +
    after.slice(match.index + match[0].length)
  return { text: next, changed: true }
}

/**
 * @param {string} databaseName
 * @param {string} databaseId
 */
export function writeDatabaseId(databaseName, databaseId) {
  const current = readConfigText()
  const next = withDatabaseId(current, databaseName, databaseId)
  if (!next.changed) return false
  writeFileSync(configPath, next.text)
  return true
}

/** The KV binding of browser sign-in for agents (docs/MCP.md). The name is the OAuth library's. */
export const signInBinding = 'OAUTH_KV'

/**
 * Put the KV namespace of `signInBinding` into the config, or its id into the
 * entry that is there. Comments stay put.
 * @param {string} text
 * @param {string} id
 */
export function withKvNamespace(text, id) {
  const entry = new RegExp(
    `\\{[^{}]*"binding"\\s*:\\s*"${signInBinding}"[^{}]*\\}`,
  ).exec(text)
  if (entry) {
    const old = /"id"\s*:\s*"([^"]*)"/.exec(entry[0])
    if (old?.[1] === id) return { text, changed: false }
    const next = old
      ? entry[0].replace(old[0], `"id": "${id}"`)
      : entry[0].replace(/\s*\}$/, `, "id": "${id}" }`)
    return { text: text.replace(entry[0], next), changed: true }
  }
  if (/^\s*"kv_namespaces"\s*:/m.test(text)) {
    throw new Error(
      `wrangler.jsonc has kv_namespaces without ${signInBinding}. Add { "binding": "${signInBinding}", "id": "${id}" } to it.`,
    )
  }
  const at = text.search(/^ {2}"queues"\s*:/m)
  if (at < 0) throw new Error('wrangler.jsonc has no queues.')
  return {
    text: `${text.slice(0, at)}  "kv_namespaces": [
    { "binding": "${signInBinding}", "id": "${id}" }
  ],
${text.slice(at)}`,
    changed: true,
  }
}

/**
 * @param {string} id
 */
export function writeKvNamespace(id) {
  const next = withKvNamespace(readConfigText(), id)
  if (!next.changed) return false
  writeFileSync(configPath, next.text)
  return true
}

/**
 * @param {string} url
 */
export function writePublicUrl(url) {
  const current = readConfigText()
  const match = /"PUBLIC_URL"\s*:\s*"([^"]*)"/.exec(current)
  if (!match) throw new Error('wrangler.jsonc has no PUBLIC_URL.')
  if (match[1] === url) return false
  const next =
    current.slice(0, match.index) +
    `"PUBLIC_URL": "${url}"` +
    current.slice(match.index + match[0].length)
  writeFileSync(configPath, next)
  return true
}
