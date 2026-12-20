import { execSync } from 'node:child_process'
import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

function gitSha(): string {
  const fromCi = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA
  if (fromCi && fromCi.length > 0) return fromCi
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'dev'
  }
}

export default defineConfig({
  plugins: [
    tailwindcss(),
    react(),
    cloudflare({ viteEnvironment: { name: 'worker' } }),
  ],
  environments: {
    worker: { build: { sourcemap: true } },
  },
  define: {
    __GIT_SHA__: JSON.stringify(gitSha()),
  },
})
