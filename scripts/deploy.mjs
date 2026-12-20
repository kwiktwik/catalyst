import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import {
  fail,
  pendingSecretsPath,
  readConfig,
  root,
  runWrangler,
  writePublicUrl,
} from './cf.mjs'

// Workers Builds runs `pnpm run build` as its build command, then `deploy:ci`
// passes --skip-build so the same commit is not built twice.
if (!process.argv.includes('--skip-build')) {
  const build = spawnSync('pnpm', ['build'], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  })
  if ((build.status ?? 1) !== 0) process.exit(build.status ?? 1)
}

const args = ['deploy']
const hadSecretsFile = existsSync(pendingSecretsPath)
if (hadSecretsFile) args.push('--secrets-file', pendingSecretsPath)

const deployed = runWrangler(args)
process.stdout.write(deployed.output)
if (deployed.status !== 0) process.exit(deployed.status)
if (hadSecretsFile) rmSync(pendingSecretsPath)

const config = readConfig()
const currentUrl = config.vars?.PUBLIC_URL ?? ''
if (currentUrl.length > 0) process.exit(0)

const match = deployed.output.match(
  /https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i,
)
if (!match) {
  console.log(
    'Deployed. wrangler.jsonc PUBLIC_URL is still empty because the workers.dev host was not in the deploy output. Set it, then deploy once more.',
  )
  process.exit(0)
}

writePublicUrl(match[0])
console.log(`Set PUBLIC_URL to ${match[0]} and deploying once more.`)
const again = runWrangler(['deploy'])
process.stdout.write(again.output)
if (again.status !== 0) fail('The deploy that sets PUBLIC_URL failed.')
