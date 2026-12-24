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

export default defineConfig({
  test: {
    projects: [
      {
        // Vite's production build replaces this. The Workers test runner does not.
        define: {
          __GIT_SHA__: JSON.stringify('test'),
        },
        // remoteBindings defaults to true, which would open the live D1.
        plugins: [
          cloudflareTest(async () => {
            const migrations = await readD1Migrations(
              path.join(root, 'migrations'),
            )
            return {
              main: './test/worker-entry.ts',
              remoteBindings: false,
              wrangler: { configPath: './wrangler.jsonc' },
              miniflare: {
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  // The production values, whatever .dev.vars says for local work.
                  LOGIN_PROVIDERS: 'kwiktwik',
                  PUBLIC_URL: 'https://catalyst.kwiktwik.com',
                },
                // KwikTwik common auth, faked in Node (test/fake-auth.ts).
                serviceBindings: { AUTH: fakeAuth },
              },
            }
          }),
        ],
        test: {
          name: 'workers',
          include: ['test/*.test.ts'],
          exclude: [
            'test/config.test.ts',
            'test/channel-seam.test.ts',
            'test/channel-docs.test.ts',
            'test/explain.test.ts',
          ],
          setupFiles: [
            './test/apply-migrations.ts',
            './test/register-fake-channel.ts',
          ],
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
