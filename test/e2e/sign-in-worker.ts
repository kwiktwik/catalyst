import type { Bindings } from '../../src/worker/env'
import worker from './channels-worker'

/**
 * The Worker of `channels-worker.ts`, for `sign-in.spec.ts`,
 * `transactional.spec.ts`, `flow-choices.spec.ts`, `pace.spec.ts` and for trying browser sign-in by hand (docs/MCP.md). Sign-in works on `PUBLIC_URL`
 * only, and `.dev.vars` names the port of `pnpm dev`, so here it is the address
 * the request came to.
 */
export default {
  ...worker,
  fetch: (request, env, ctx) =>
    worker.fetch(
      request,
      { ...env, PUBLIC_URL: new URL(request.url).origin },
      ctx,
    ),
} satisfies ExportedHandler<Bindings>
