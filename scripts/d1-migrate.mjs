import { fail, readConfig, runWrangler } from './cf.mjs'

const remote = process.argv.includes('--remote')
const local = process.argv.includes('--local')
if (remote === local) {
  fail('Pass exactly one of --local or --remote.')
}

const config = readConfig()
const name = config.d1_databases?.[0]?.database_name
if (!name) fail('wrangler.jsonc has no D1 database_name.')

const result = runWrangler([
  'd1',
  'migrations',
  'apply',
  name,
  remote ? '--remote' : '--local',
  '--force',
])
process.stdout.write(result.output)
process.exit(result.status)
