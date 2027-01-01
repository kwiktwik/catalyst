import type { Context } from 'hono'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { agentKeyRoutes } from './api/agent-keys'
import { approvalRoutes } from './api/approvals'
import { changeRoutes } from './api/changes'
import { channelKindRoutes, channelRoutes } from './api/channels'
import { deliveryRoutes } from './api/deliveries'
import { eventRoutes } from './api/events'
import { flowPeopleRoutes } from './api/flow-people'
import { flowRoutes } from './api/flows'
import { onlyPerson } from './api/own-product'
import { peopleRoutes } from './api/people'
import { moveRoutes, productMoveRoutes } from './api/product-moves'
import { productRoutes } from './api/products'
import { ruleRoutes } from './api/rules'
import { statusRoutes } from './api/status'
import { builtFile } from './assets'
import { authRoutes } from './auth/routes'
import { requireSession } from './auth/session'
import { callbackRoutes } from './callbacks'
import { readMeta } from './db/meta'
import { type AppEnv, apiError, appOrigin, fromOwnOrigin } from './http'
import { ingestRoutes } from './ingest'
import { llmsText } from './mcp/llms'
import { mcpRoutes } from './mcp/routes'
import { oauthRoutes, wellKnownRoutes } from './oauth/routes'
import { signInFor } from './oauth/server'
import { oldestOverdueRunSeconds } from './pipeline/flow-runs'
import { pruneMeta } from './pipeline/prune'
import { oldestOverdueSeconds } from './pipeline/tick'
import { Refusal } from './services/refusal'
import { gitSha } from './sha'
import { unsubscribeRoutes } from './unsubscribe/routes'

const app = new Hono<AppEnv>()

function notFound(c: Context<AppEnv>) {
  return c.json(
    {
      error: {
        code: 'not_found',
        message: 'No route matches this path.',
      },
    },
    404,
  )
}

function ageSeconds(now: number, raw: string | undefined): number | null {
  if (raw == null) return null
  const then = Number(raw)
  if (!Number.isFinite(then)) return null
  return Math.max(0, Math.floor((now - then) / 1000))
}

app.get('/health', async (c) => {
  const now = Date.now()
  try {
    const [rows, overdue, overdueRun] = await Promise.all([
      readMeta(c.env),
      oldestOverdueSeconds(c.env, now),
      oldestOverdueRunSeconds(c.env, now),
    ])
    return c.json({
      ok: true,
      sha: gitSha,
      d1: true,
      cron_age_seconds: ageSeconds(now, rows.get('cron_last_tick_at')),
      queue_events_age_seconds: ageSeconds(
        now,
        rows.get('queue_events_last_ping_at'),
      ),
      queue_sends_age_seconds: ageSeconds(
        now,
        rows.get('queue_sends_last_ping_at'),
      ),
      oldest_overdue_seconds: overdue,
      oldest_overdue_run_seconds: overdueRun,
      prune_age_seconds: ageSeconds(now, rows.get(pruneMeta.lastRunAt)),
    })
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'health_d1_failed',
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
    return c.json(
      {
        ok: false,
        sha: gitSha,
        d1: false,
        cron_age_seconds: null,
        queue_events_age_seconds: null,
        queue_sends_age_seconds: null,
        oldest_overdue_seconds: null,
        oldest_overdue_run_seconds: null,
        prune_age_seconds: null,
      },
      503,
    )
  }
})

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

/** A request that changes state must carry the app's own `Origin`. */
const sameOrigin = createMiddleware<AppEnv>(async (c, next) => {
  if (safeMethods.has(c.req.method)) return next()
  if (fromOwnOrigin(c)) return next()
  return apiError(
    c,
    403,
    'forbidden_origin',
    'This request must come from the Catalyst app itself.',
  )
})

const movesByPerson = onlyPerson('move a product to another account')

/** `/api`: the dashboard, with the session cookie. Only the login routes go without a session. */
const api = new Hono<AppEnv>()
  // Before the session: a key gets this answer with and without one.
  .use('/products/:id/move', movesByPerson)
  .use('/moves/*', movesByPerson)
  .use(sameOrigin)
  .use(async (c, next) => {
    const path = c.req.path
    if (path === '/api/auth/providers' || path.startsWith('/api/auth/login/')) {
      return next()
    }
    return requireSession(c, next)
  })
  .route('/auth', authRoutes)
  .route('/products', productRoutes)
  .route('/products/:id', eventRoutes)
  .route('/products/:id', peopleRoutes)
  .route('/products/:id', channelRoutes)
  .route('/products/:id', ruleRoutes)
  .route('/products/:id', flowRoutes)
  .route('/products/:id', flowPeopleRoutes)
  .route('/products/:id', deliveryRoutes)
  .route('/products/:id', statusRoutes)
  .route('/products/:id', agentKeyRoutes)
  .route('/products/:id', changeRoutes)
  .route('/products/:id', approvalRoutes)
  .route('/products/:id', productMoveRoutes)
  .route('/moves', moveRoutes)
  .route('/channel-kinds', channelKindRoutes)

api.all('*', notFound)

app.route('/api', api)
// Before the write-key routes: a provider has no write key.
app.route('/v1/callbacks', callbackRoutes)
app.route('/v1', ingestRoutes)
app.all('/v1/*', notFound)
app.route('/mcp', mcpRoutes)
// Browser sign-in for agents. Without it, these answer `404` in JSON: a client
// looks here after a `401` and must not get the web page.
app.route('/oauth', oauthRoutes)
app.all('/oauth', notFound)
app.all('/oauth/*', notFound)
app.route('/.well-known', wellKnownRoutes)
app.all('/.well-known/*', notFound)
app.get('/llms.txt', (c) =>
  c.text(
    llmsText(
      c.env,
      appOrigin(c.env, c.req.url),
      signInFor(c.env, c.req.url) !== null,
    ),
  ),
)
app.route('/u', unsubscribeRoutes)
app.all('/u', notFound)
app.all('/u/*', notFound)
app.all('/assets/*', builtFile)
app.notFound(notFound)

app.onError((error, c) => {
  if (error instanceof Refusal) {
    return apiError(c, error.status, error.code, error.message, error.details)
  }
  if (error instanceof HTTPException && error.status === 400) {
    return apiError(
      c,
      400,
      'invalid_body',
      'Send the request body as JSON with Content-Type: application/json.',
    )
  }
  console.log(
    JSON.stringify({
      event: 'request_failed',
      path: c.req.path,
      message: error instanceof Error ? error.message : 'unknown',
    }),
  )
  return apiError(
    c,
    500,
    'internal_error',
    'Something went wrong on our side. Try again in a moment.',
  )
})

/** The typed `/api` routes, for the `hc` client in `src/client`. */
export type ApiType = typeof api

export { app }
