import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The app as `channels.vite.config.ts` serves it, with the preview feature
 * `flows` on, for `flows.spec.ts`. Its own D1 state, for the same reason.
 */
export default defineConfig({
  cacheDir: 'node_modules/.vite-flows',
  plugins: [
    tailwindcss(),
    react(),
    cloudflare({
      viteEnvironment: { name: 'worker' },
      persistState: { path: '.wrangler/e2e-flows' },
      inspectorPort: false,
      config: {
        main: './test/e2e/channels-worker.ts',
        vars: { PREVIEW_FEATURES: 'flows' },
      },
    }),
  ],
  define: {
    __GIT_SHA__: JSON.stringify('e2e'),
  },
})
