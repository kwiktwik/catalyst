import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The app as `vite.config.ts` serves it, with the Worker entry
 * `test/e2e/channels-worker.ts` (the fake kind and the spec's receiver host).
 * Its own D1 state, because two dev servers cannot share `.wrangler/state`;
 * `playwright.config.ts` applies the migrations to it first.
 */
export default defineConfig({
  cacheDir: 'node_modules/.vite-channels',
  plugins: [
    tailwindcss(),
    react(),
    cloudflare({
      viteEnvironment: { name: 'worker' },
      persistState: { path: '.wrangler/e2e-channels' },
      inspectorPort: false,
      config: { main: './test/e2e/channels-worker.ts' },
    }),
  ],
  define: {
    __GIT_SHA__: JSON.stringify('e2e'),
  },
})
