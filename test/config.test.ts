import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

type WranglerConfig = {
  name: string
  main: string
  assets: {
    not_found_handling: string
    run_worker_first: string[]
  }
  d1_databases: Array<{
    binding: string
    database_name: string
    database_id: string
    migrations_dir: string
  }>
  queues: {
    producers: Array<{ binding: string; queue: string }>
    consumers: Array<{
      queue: string
      max_batch_size: number
      max_batch_timeout: number
      max_retries: number
      dead_letter_queue: string
    }>
  }
  triggers: { crons: string[] }
  ratelimits: Array<{
    name: string
    namespace_id: string
    simple: { limit: number; period: number }
  }>
  secrets: { required: string[] }
  vars: Record<string, string>
}

/** Strip JSONC comments without touching `//` or `/*` inside strings. */
function stripJsonc(text: string): string {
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

function readConfig(): WranglerConfig {
  const configPath = join(
    dirname(fileURLToPath(import.meta.url)),
    '../wrangler.jsonc',
  )
  const text = readFileSync(configPath, 'utf8')
  const parsed: unknown = JSON.parse(stripJsonc(text))
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('wrangler.jsonc is not an object.')
  }
  return parsed as WranglerConfig
}

const config = readConfig()

it('declares the Worker, D1, queues, crons, rate limiters, secret and vars', () => {
  expect(config.name).toBe('catalyst')
  expect(config.main).toBe('src/worker/index.ts')
  expect(config.assets.not_found_handling).toBe('single-page-application')
  expect(config.assets.run_worker_first).toEqual([
    '/api/*',
    '/v1/*',
    '/u/*',
    '/health',
    '/mcp',
    '/mcp/*',
    '/oauth/*',
    '/.well-known/*',
    '/llms.txt',
    '/assets/*',
  ])

  expect(config.d1_databases).toEqual([
    {
      binding: 'DB',
      database_name: 'catalyst',
      database_id: '209bbb85-61fd-4f30-8eb9-415dbeff0260',
      migrations_dir: 'migrations',
    },
  ])

  expect(config.queues.producers).toEqual([
    { binding: 'EVENTS', queue: 'catalyst-events' },
    { binding: 'SENDS', queue: 'catalyst-sends' },
  ])
  expect(config.queues.consumers).toEqual([
    {
      queue: 'catalyst-events',
      max_batch_size: 50,
      max_batch_timeout: 1,
      max_retries: 5,
      dead_letter_queue: 'catalyst-dlq',
    },
    {
      queue: 'catalyst-sends',
      max_batch_size: 10,
      max_batch_timeout: 1,
      max_retries: 5,
      dead_letter_queue: 'catalyst-dlq',
    },
  ])

  expect(config.triggers.crons).toEqual(['* * * * *', '0 3 * * *'])
  expect(config.ratelimits).toEqual([
    {
      name: 'AUTH_LIMITER',
      namespace_id: '1001',
      simple: { limit: 10, period: 60 },
    },
    {
      name: 'INGEST_LIMITER',
      namespace_id: '1002',
      simple: { limit: 1000, period: 60 },
    },
    {
      name: 'AGENT_LIMITER',
      namespace_id: '1003',
      simple: { limit: 120, period: 60 },
    },
  ])
  expect(config.secrets.required).toEqual(['ENCRYPTION_KEY'])
  expect(config.vars).toMatchObject({
    ALLOW_SIGNUP: 'true',
    LOGIN_PROVIDERS: 'kwiktwik',
    EVENT_RETENTION_DAYS: '90',
    DELIVERY_RETENTION_DAYS: '180',
    PREVIEW_FEATURES: 'flows',
  })
  expect(config.vars.PUBLIC_URL).toMatch(/^https:\/\/.+/)
})

it('CI runs every Playwright project in exactly one part', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const read = (file: string) => readFileSync(join(root, file), 'utf8')
  const [projectList = ''] = read('playwright.config.ts')
    .split('  projects: [')
    .slice(1)
    .map((rest) => rest.split('  webServer: [')[0] ?? '')
  const projects = [...projectList.matchAll(/^ {6}name: '([^']+)',$/gm)].map(
    (match) => match[1],
  )
  const parts = [
    ...read('.github/workflows/ci.yml').matchAll(
      /^ +projects: (\S+)\n +shard: (\d+)\/(\d+)$/gm,
    ),
  ].map(([, names, shard, of]) => ({ names, shard: Number(shard), of }))
  // A project's shards are 1/n … n/n, each once.
  const covered = new Map<string, number>()
  for (const { names, of } of parts) {
    const shards = parts.filter((part) => part.names === names)
    expect(shards.map((part) => part.shard)).toEqual(
      Array.from({ length: Number(of) }, (_, index) => index + 1),
    )
    for (const name of names?.split(',') ?? []) {
      covered.set(name, (covered.get(name) ?? 0) + 1 / Number(of))
    }
  }
  expect(projects).toContain('channels')
  expect(Object.fromEntries(covered)).toEqual(
    Object.fromEntries(projects.map((name) => [name, 1])),
  )
})
