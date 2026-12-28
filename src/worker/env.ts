declare namespace Cloudflare {
  interface Env {
    /** The built web app (docs/DEPLOY.md). */
    ASSETS: Fetcher
    DB: D1Database
    EVENTS: Queue
    SENDS: Queue
    AUTH_LIMITER: RateLimit
    INGEST_LIMITER: RateLimit
    /** `/mcp`, per agent key. */
    AGENT_LIMITER: RateLimit
    ALLOW_SIGNUP: string
    /** Comma-separated login provider ids (src/worker/auth/providers). */
    LOGIN_PROVIDERS: string
    /** KwikTwik common auth, entrypoint CatalystAuth. Absent on a Catalyst without it. */
    AUTH?: Fetcher
    /** Browser sign-in for agents (src/worker/oauth). Without it agents use keys. */
    OAUTH_KV?: KVNamespace
    PUBLIC_URL: string
    /** Comma-separated names of the parts with an off switch that are on (src/worker/preview.ts). */
    PREVIEW_FEATURES?: string
    EVENT_RETENTION_DAYS: string
    DELIVERY_RETENTION_DAYS: string
    ENCRYPTION_KEY: string
  }
}

/** Worker bindings. This is the Env wrangler types would generate from wrangler.jsonc. */
export type Bindings = Cloudflare.Env
