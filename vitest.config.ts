import path from 'node:path'
import { fileURLToPath } from 'node:url'
// Successor of @cloudflare/vitest-pool-workers. That package cannot run
// this repo's compatibility date (2026-12-19).
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
import { fakeAuth } from './test/fake-auth'

const root = path.dirname(fileURLToPath(import.meta.url))

// Local fixture only. The production key is set by bootstrap, not by tests.
process.env.ENCRYPTION_KEY ??= 'MDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA='

/**
 * `more` are vars that differ from `wrangler.jsonc`. Browser sign-in for agents
 * works on `PUBLIC_URL` only, and the tests call `https://catalyst.test`, so it
 * is off unless they are the same.
 */
function worker(
  more: Record<string, string> = {},
  kvNamespaces: string[] = [],
) {
  return cloudflareTest(async () => {
    const migrations = await readD1Migrations(path.join(root, 'migrations'))
    return {
      main: './test/worker-entry.ts',
      // It defaults to true, which would open the live D1.
      remoteBindings: false,
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          // The production values, whatever .dev.vars says for local work.
          LOGIN_PROVIDERS: 'kwiktwik',
          PUBLIC_URL: 'https://catalyst.kwiktwik.com',
          ...more,
        },
        kvNamespaces,
        // KwikTwik common auth, faked in Node (test/fake-auth.ts).
        serviceBindings: { AUTH: fakeAuth },
      },
    }
  })
}

const setupFiles = [
  './test/apply-migrations.ts',
  './test/register-fake-channel.ts',
]

export default defineConfig({
  test: {
    projects: [
      {
        // Vite's production build replaces this. The Workers test runner does not.
        define: {
          __GIT_SHA__: JSON.stringify('test'),
        },
        plugins: [worker()],
        test: {
          name: 'workers',
          include: ['test/*.test.ts'],
          exclude: [
            'test/config.test.ts',
            'test/channel-seam.test.ts',
            'test/channel-docs.test.ts',
            'test/explain.test.ts',
            'test/sign-in.test.ts',
          ],
          setupFiles,
        },
      },
      {
        // Browser sign-in, and every suite about agents again with agents that signed in (test/mcp.ts).
        define: { __GIT_SHA__: JSON.stringify('test') },
        plugins: [
          worker(
            { AGENTS_SIGN_IN: 'yes', PUBLIC_URL: 'https://catalyst.test' },
            ['OAUTH_KV'],
          ),
        ],
        test: {
          name: 'signed-in',
          include: [
            'test/sign-in.test.ts',
            'test/mcp-*.test.ts',
            'test/approvals.test.ts',
            'test/agent-keys.test.ts',
            'test/delete-product.test.ts',
            'test/move-product.test.ts',
          ],
          setupFiles,
        },
      },
      {
        // The queue and send-once suites again, with flows live on the same events (test/ingest.ts).
        define: { __GIT_SHA__: JSON.stringify('test') },
        plugins: [worker({ LIVE_FLOWS: 'yes' })],
        test: {
          name: 'flows-live',
          include: [
            'test/send-*.test.ts',
            'test/dispatch-checks.test.ts',
            'test/out-of-order.test.ts',
            'test/outage.test.ts',
            'test/repair.test.ts',
            'test/retry.test.ts',
            'test/rule-matching.test.ts',
            'test/tick-claim.test.ts',
            'test/track-idempotent.test.ts',
            'test/unless.test.ts',
            'test/wait.test.ts',
          ],
          setupFiles,
        },
      },
      {
        test: {
          name: 'config',
          environment: 'node',
          include: [
            'test/config.test.ts',
            'test/channel-seam.test.ts',
            'test/channel-docs.test.ts',
            'test/explain.test.ts',
          ],
        },
      },
    ],
  },
})
