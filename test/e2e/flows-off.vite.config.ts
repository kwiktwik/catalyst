import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The app as `channels.vite.config.ts` serves it, with flows switched off, for
 * `flows-off.spec.ts`. Its own D1 state, for the same reason.
 */
export default defineConfig({
  cacheDir: 'node_modules/.vite-flows-off',
  plugins: [
    tailwindcss(),
    react(),
    cloudflare({
      viteEnvironment: { name: 'worker' },
      persistState: { path: '.wrangler/e2e-flows-off' },
      inspectorPort: false,
      config: {
        main: './test/e2e/channels-worker.ts',
        vars: { PREVIEW_FEATURES: '' },
      },
    }),
  ],
  define: {
    __GIT_SHA__: JSON.stringify('e2e'),
  },
})
