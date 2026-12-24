import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  readConfig,
  readConfigText,
  root,
  stripJsonc,
  withKvNamespace,
  wranglerEnv,
} from './cf.mjs'

test('drops CLOUDFLARE_API_TOKEN outside Workers Builds', () => {
  const env = wranglerEnv({ CLOUDFLARE_API_TOKEN: 'preprod' }, {})
  assert.equal('CLOUDFLARE_API_TOKEN' in env, false)
})

test('keeps CLOUDFLARE_API_TOKEN in Workers Builds', () => {
  const env = wranglerEnv(
    { CLOUDFLARE_API_TOKEN: 'build', WORKERS_CI: '1' },
    {},
  )
  assert.equal(env.CLOUDFLARE_API_TOKEN, 'build')
})

test('drops CLOUDFLARE_API_TOKEN in GitHub Actions, which does not deploy', () => {
  const env = wranglerEnv(
    { CLOUDFLARE_API_TOKEN: 'secret', GITHUB_ACTIONS: 'true' },
    {},
  )
  assert.equal('CLOUDFLARE_API_TOKEN' in env, false)
})

test('does not change the environment it was given', () => {
  const base = { CLOUDFLARE_API_TOKEN: 'preprod' }
  wranglerEnv(base, {})
  assert.equal(base.CLOUDFLARE_API_TOKEN, 'preprod')
})

test('account id: environment first, then wrangler.jsonc', () => {
  assert.equal(
    wranglerEnv({}, { account_id: 'from-config' }).CLOUDFLARE_ACCOUNT_ID,
    'from-config',
  )
  assert.equal(
    wranglerEnv(
      { CLOUDFLARE_ACCOUNT_ID: 'from-env' },
      { account_id: 'from-config' },
    ).CLOUDFLARE_ACCOUNT_ID,
    'from-env',
  )
})

const kvId = '0123456789abcdef0123456789abcdef'

test('the config of the PR has no sign-in namespace, and one is added next to its comments', () => {
  const { kv_namespaces: before, ...rest } = readConfig()
  const text =
    before === undefined
      ? readConfigText()
      : readConfigText().replace(/^ {2}"kv_namespaces": \[[^\]]*\],\n/m, '')
  const added = withKvNamespace(text, kvId)
  assert.equal(added.changed, true)
  assert.deepEqual(JSON.parse(stripJsonc(added.text)), {
    ...rest,
    kv_namespaces: [{ binding: 'OAUTH_KV', id: kvId }],
  })
  // Only lines are added, so the comments are all there.
  assert.equal(
    added.text.replace(/^ {2}"kv_namespaces": \[[^\]]*\],\n/m, ''),
    text,
  )
  assert.deepEqual(withKvNamespace(added.text, kvId), {
    text: added.text,
    changed: false,
  })
  const other = 'f'.repeat(32)
  assert.deepEqual(
    JSON.parse(stripJsonc(withKvNamespace(added.text, other).text))
      .kv_namespaces,
    [{ binding: 'OAUTH_KV', id: other }],
  )
})

/** A `pnpm` that answers like Wrangler, with one KV namespace store in a file. */
const fakePnpm = `#!/usr/bin/env node
const { existsSync, readFileSync, writeFileSync, appendFileSync } = require('node:fs')
const args = process.argv.slice(4)
const line = args.join(' ')
appendFileSync('calls.txt', line + '\\n')
const store = existsSync('kv.json') ? JSON.parse(readFileSync('kv.json', 'utf8')) : []
if (line === 'd1 list --json') console.log(readFileSync('d1.json', 'utf8'))
else if (line === 'kv namespace list') console.log(JSON.stringify(store, null, 2))
else if (line.startsWith('kv namespace create ')) {
  writeFileSync('kv.json', JSON.stringify([...store, { id: '${kvId}', title: args[3] }]))
  console.log('Created')
} else if (line.startsWith('secret list')) console.log('[{ "name": "ENCRYPTION_KEY" }]')
else if (!line.startsWith('queues info ')) process.exit(1)
`

test('bootstrap creates the KV namespace once and writes its id', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'catalyst-bootstrap-'))
  t.after(() => rmSync(folder, { recursive: true }))
  cpSync(join(root, 'scripts'), join(folder, 'scripts'), { recursive: true })
  const config = join(folder, 'wrangler.jsonc')
  writeFileSync(
    config,
    readConfigText().replace(/^ {2}"kv_namespaces": \[[^\]]*\],\n/m, ''),
  )
  const [database] = readConfig().d1_databases
  writeFileSync(
    join(folder, 'd1.json'),
    JSON.stringify([
      { name: database.database_name, uuid: database.database_id },
    ]),
  )
  mkdirSync(join(folder, 'bin'))
  writeFileSync(join(folder, 'bin', 'pnpm'), fakePnpm)
  chmodSync(join(folder, 'bin', 'pnpm'), 0o755)
  const run = () =>
    spawnSync(process.execPath, [join(folder, 'scripts', 'bootstrap.mjs')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(folder, 'bin')}:${process.env.PATH}`,
      },
    })

  const first = run()
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Bootstrap finished/)
  const written = readFileSync(config, 'utf8')
  assert.deepEqual(JSON.parse(stripJsonc(written)).kv_namespaces, [
    { binding: 'OAUTH_KV', id: kvId },
  ])

  const second = run()
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /Nothing to change/)
  assert.equal(readFileSync(config, 'utf8'), written)
  const calls = readFileSync(join(folder, 'calls.txt'), 'utf8')
  assert.equal(calls.match(/kv namespace create catalyst-oauth/g)?.length, 1)
})
