import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The app as `vite.config.ts` serves it, with `ALLOW_SIGNUP` set to "false".
 * Its state is in memory: two dev servers cannot share `.wrangler/state`.
 */
export default defineConfig({
  cacheDir: 'node_modules/.vite-signup-closed',
  plugins: [
    tailwindcss(),
    react(),
    cloudflare({
      viteEnvironment: { name: 'worker' },
      persistState: false,
      inspectorPort: false,
      config: { vars: { ALLOW_SIGNUP: 'false', LOGIN_PROVIDERS: 'dev' } },
    }),
  ],
  define: {
    __GIT_SHA__: JSON.stringify('e2e'),
  },
})
