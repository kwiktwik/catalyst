declare namespace Cloudflare {
  interface Env {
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
    PUBLIC_URL: string
    /** Comma-separated names of the parts with an off switch that are on (src/worker/preview.ts). */
    PREVIEW_FEATURES?: string
    EVENT_RETENTION_DAYS: string
    DELIVERY_RETENTION_DAYS: string
    ENCRYPTION_KEY: string
    /** Only in the project `flows-live`: every product of a test gets live flows (test/ingest.ts). */
    LIVE_FLOWS?: string
    TEST_MIGRATIONS: Array<{ name: string; queries: string[] }>
  }
}
