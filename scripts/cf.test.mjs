import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wranglerEnv } from './cf.mjs'

test('drops CLOUDFLARE_API_TOKEN outside GitHub Actions', () => {
  const env = wranglerEnv({ CLOUDFLARE_API_TOKEN: 'preprod' }, {})
  assert.equal('CLOUDFLARE_API_TOKEN' in env, false)
})

test('keeps CLOUDFLARE_API_TOKEN in GitHub Actions', () => {
  const env = wranglerEnv(
    { CLOUDFLARE_API_TOKEN: 'secret', GITHUB_ACTIONS: 'true' },
    {},
  )
  assert.equal(env.CLOUDFLARE_API_TOKEN, 'secret')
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
