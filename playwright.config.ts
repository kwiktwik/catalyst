import { defineConfig, devices } from '@playwright/test'

const port = 5173
const baseURL = `http://127.0.0.1:${port}`

// A second dev server with ALLOW_SIGNUP "false", for the closed Sign up screen.
const closedPort = 5174
const closedURL = `http://127.0.0.1:${closedPort}`

// A third, whose Worker also holds the fake channel kind and routes the specs'
// local webhook receiver (channels, rules, conflict, messages, unsubscribe, settings, screens, why, home and approvals specs).
const channelsPort = 5175
const channelsURL = `http://127.0.0.1:${channelsPort}`
const channelsState = '.wrangler/e2e-channels'

// A fourth, like the third, with the preview feature `flows` on.
const flowsPort = 5176
const flowsURL = `http://127.0.0.1:${flowsPort}`
const flowsState = '.wrangler/e2e-flows'

export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: false,
  forbidOnly: process.env.CI === 'true',
  retries: 0,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: [
        'signup-closed.spec.ts',
        'channels.spec.ts',
        'rules.spec.ts',
        'rule-pages.spec.ts',
        'conflict.spec.ts',
        'messages.spec.ts',
        'rule-wait.spec.ts',
        'messages-wait.spec.ts',
        'unsubscribe.spec.ts',
        'templates.spec.ts',
        'settings.spec.ts',
        'screens.spec.ts',
        'why.spec.ts',
        'home.spec.ts',
        'approvals.spec.ts',
        'flows.spec.ts',
      ],
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'signup-closed',
      testMatch: 'signup-closed.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: closedURL },
    },
    {
      name: 'channels',
      testMatch: [
        'channels.spec.ts',
        'rules.spec.ts',
        'rule-pages.spec.ts',
        'conflict.spec.ts',
        'messages.spec.ts',
        'rule-wait.spec.ts',
        'messages-wait.spec.ts',
        'unsubscribe.spec.ts',
        'templates.spec.ts',
        'settings.spec.ts',
        'screens.spec.ts',
        'why.spec.ts',
        'home.spec.ts',
        'approvals.spec.ts',
      ],
      use: { ...devices['Desktop Chrome'], baseURL: channelsURL },
    },
    {
      name: 'flows',
      testMatch: 'flows.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: flowsURL },
    },
  ],
  webServer: [
    {
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm db:migrate:local && pnpm dev --host 127.0.0.1 --port ${port} --strictPort`,
      url: `${baseURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec vite --config test/e2e/signup-closed.vite.config.ts --host 127.0.0.1 --port ${closedPort} --strictPort`,
      // Its D1 is empty, so /health answers 503; this route needs no table.
      url: `${closedURL}/api/auth/providers`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec wrangler d1 migrations apply catalyst --local --persist-to ${channelsState} && pnpm exec vite --config test/e2e/channels.vite.config.ts --host 127.0.0.1 --port ${channelsPort} --strictPort`,
      url: `${channelsURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec wrangler d1 migrations apply catalyst --local --persist-to ${flowsState} && pnpm exec vite --config test/e2e/flows.vite.config.ts --host 127.0.0.1 --port ${flowsPort} --strictPort`,
      url: `${flowsURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
  ],
})
