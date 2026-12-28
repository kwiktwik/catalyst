import { defineConfig, devices } from '@playwright/test'

const port = 5173
const baseURL = `http://127.0.0.1:${port}`

// A second dev server with ALLOW_SIGNUP "false", for the closed Sign up screen.
const closedPort = 5174
const closedURL = `http://127.0.0.1:${closedPort}`

// A third, whose Worker also holds the fake channel kind and routes the specs'
// local webhook receiver (channels, rules, conflict, messages, unsubscribe, settings, screens, why, home, approvals and flow specs).
const channelsPort = 5175
const channelsURL = `http://127.0.0.1:${channelsPort}`
const channelsState = '.wrangler/e2e-channels'

// A fourth, like the third, with flows switched off.
const flowsOffPort = 5176
const flowsOffURL = `http://127.0.0.1:${flowsOffPort}`
const flowsOffState = '.wrangler/e2e-flows-off'

// A fifth, where agents can sign in with the browser, and with every part on.
const signInPort = 5177
const signInURL = `http://127.0.0.1:${signInPort}`
const signInState = '.wrangler/e2e-sign-in'

// CI runs the projects in parts (.github/workflows/ci.yml); a part starts only
// its own dev servers. Unset: everything.
const only = process.env.E2E_PROJECTS?.split(',')
const runs = ({ name }: { name: string }) => !only || only.includes(name)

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
        'flow-why.spec.ts',
        'flow-people.spec.ts',
        'live-lists.spec.ts',
        'pause.spec.ts',
        'flows-off.spec.ts',
        'sign-in.spec.ts',
        'transactional.spec.ts',
        'flow-choices.spec.ts',
        'pace.spec.ts',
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
      // Every test makes its own product and every worker its own receiver, so
      // the tests of one file can share the workers (and CI's shards).
      fullyParallel: true,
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
        'flows.spec.ts',
        'flow-why.spec.ts',
        'flow-people.spec.ts',
        'live-lists.spec.ts',
        'pause.spec.ts',
      ],
      use: { ...devices['Desktop Chrome'], baseURL: channelsURL },
    },
    {
      name: 'flows-off',
      testMatch: 'flows-off.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: flowsOffURL },
    },
    {
      name: 'sign-in',
      testMatch: [
        'sign-in.spec.ts',
        'transactional.spec.ts',
        'flow-choices.spec.ts',
        'pace.spec.ts',
      ],
      use: { ...devices['Desktop Chrome'], baseURL: signInURL },
    },
  ].filter(runs),
  webServer: [
    {
      name: 'chromium',
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm db:migrate:local && pnpm dev --host 127.0.0.1 --port ${port} --strictPort`,
      url: `${baseURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      name: 'signup-closed',
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec vite --config test/e2e/signup-closed.vite.config.ts --host 127.0.0.1 --port ${closedPort} --strictPort`,
      // Its D1 is empty, so /health answers 503; this route needs no table.
      url: `${closedURL}/api/auth/providers`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      name: 'channels',
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec wrangler d1 migrations apply catalyst --local --persist-to ${channelsState} && pnpm exec vite --config test/e2e/channels.vite.config.ts --host 127.0.0.1 --port ${channelsPort} --strictPort`,
      url: `${channelsURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      name: 'flows-off',
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec wrangler d1 migrations apply catalyst --local --persist-to ${flowsOffState} && pnpm exec vite --config test/e2e/flows-off.vite.config.ts --host 127.0.0.1 --port ${flowsOffPort} --strictPort`,
      url: `${flowsOffURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
    {
      name: 'sign-in',
      command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; grep -q '^LOGIN_PROVIDERS=' .dev.vars || echo 'LOGIN_PROVIDERS=dev' >> .dev.vars; pnpm exec wrangler d1 migrations apply catalyst --local --persist-to ${signInState} && pnpm exec vite --config test/e2e/sign-in.vite.config.ts --host 127.0.0.1 --port ${signInPort} --strictPort`,
      url: `${signInURL}/health`,
      reuseExistingServer: process.env.CI !== 'true',
      timeout: 120_000,
    },
  ].filter(runs),
})
