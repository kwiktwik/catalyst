import { defineConfig, devices } from '@playwright/test'

const port = 5173
const baseURL = `http://127.0.0.1:${port}`

// A second dev server with ALLOW_SIGNUP "false", for the closed Sign up screen.
const closedPort = 5174
const closedURL = `http://127.0.0.1:${closedPort}`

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
      testIgnore: 'signup-closed.spec.ts',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'signup-closed',
      testMatch: 'signup-closed.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: closedURL },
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
  ],
})
