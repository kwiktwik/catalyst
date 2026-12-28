import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The app as `vite.config.ts` serves it, with the KV binding that turns browser
 * sign-in for agents on, for `sign-in.spec.ts`, and with the parts on that
 * `wrangler.jsonc` leaves out, for `transactional.spec.ts`, `flow-choices.spec.ts` and `pace.spec.ts`. Its own local state, because two
 * dev servers cannot share `.wrangler/state`.
 */
export default defineConfig({
  cacheDir: 'node_modules/.vite-sign-in',
  plugins: [
    tailwindcss(),
    react(),
    cloudflare({
      viteEnvironment: { name: 'worker' },
      persistState: { path: '.wrangler/e2e-sign-in' },
      inspectorPort: false,
      config: (config) => {
        config.main = './test/e2e/sign-in-worker.ts'
        config.vars = {
          ...config.vars,
          PREVIEW_FEATURES:
            'flows,transactional,message_conditions,flow_key,channel_pace',
        }
        config.kv_namespaces = [{ binding: 'OAUTH_KV', id: 'e2e-sign-in' }]
      },
    }),
  ],
  define: {
    __GIT_SHA__: JSON.stringify('e2e'),
  },
})
