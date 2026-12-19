import type { Context } from 'hono'
import { Hono } from 'hono'
import { readMeta } from './db/meta'
import type { Bindings } from './env'
import { gitSha } from './sha'

type AppEnv = { Bindings: Bindings }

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
    const rows = await readMeta(c.env)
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
      },
      503,
    )
  }
})

app.all('/api', notFound)
app.all('/api/*', notFound)
app.all('/v1', notFound)
app.all('/v1/*', notFound)
app.all('/u', notFound)
app.all('/u/*', notFound)
app.notFound(notFound)

export { app }
