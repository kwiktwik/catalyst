import { runWrangler } from './cf.mjs'

// Same login as deploy. Extra arguments go to `wrangler rollback`
// (a version id, `--message`). Output is captured, so Wrangler cannot prompt.
const args = process.argv.slice(2)
const result = runWrangler(['rollback', ...args, '--yes'])
process.stdout.write(result.output)
process.exit(result.status)
