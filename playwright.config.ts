import { defineConfig, devices } from '@playwright/test'

const port = 5173
const baseURL = `http://127.0.0.1:${port}`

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
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `test -f .dev.vars || cp .dev.vars.example .dev.vars; pnpm db:migrate:local && pnpm dev --host 127.0.0.1 --port ${port} --strictPort`,
    url: `${baseURL}/health`,
    reuseExistingServer: process.env.CI !== 'true',
    timeout: 120_000,
  },
})
