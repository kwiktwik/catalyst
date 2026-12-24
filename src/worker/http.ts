import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { validator } from 'hono/validator'
import type { z } from 'zod'
import type { AgentAccess, WriteKeyScope } from './db/schema'
import type { Bindings } from './env'
import type { SignIn } from './oauth/server'

export type SessionAccount = { id: string; email: string }

export type AppEnv = {
  Bindings: Bindings
  Variables: {
    account: SessionAccount
    productId: string
    /** Set by the `/v1` write-key check. */
    writeKeyId: string
    writeKeyScope: WriteKeyScope
    /** Set by the `/mcp` agent-key check. */
    agentKeyId: string
    agentAccess: AgentAccess
    /** The agent signed in with the browser and has no key. */
    agentSignedIn: boolean
    /** Set on the sign-in paths. */
    signIn: SignIn
  }
}

export type ApiError = { error: { code: string; message: string } }

/** `{ "error": { "code", "message" } }`: the one error shape of `/api` and `/v1`. */
export function apiError<S extends ContentfulStatusCode>(
  c: Context,
  status: S,
  code: string,
  message: string,
  details?: object,
) {
  const body: ApiError = { error: { code, message, ...details } }
  return c.json(body, status)
}

/**
 * Validates the JSON body with zod. The first problem answers `400` with the code
 * `invalid_<field>` and the schema's sentence, so the screen can put it next to that field.
 */
export function jsonBody<T extends z.ZodType>(schema: T) {
  return validator('json', (value, c) => {
    const parsed = schema.safeParse(value)
    if (parsed.success) return parsed.data as z.output<T>
    const issue = parsed.error.issues[0]
    const field =
      issue && typeof issue.path[0] === 'string' ? issue.path[0] : 'body'
    return apiError(
      c,
      400,
      `invalid_${field}`,
      issue?.message ?? 'The request body is not valid.',
    )
  })
}

export function isoTime(ms: number): string
export function isoTime(ms: number | null): string | null
export function isoTime(ms: number | null): string | null {
  return ms == null ? null : new Date(ms).toISOString()
}

/** The address of this app for a link: `PUBLIC_URL`, or where the request came to when that is not an address. */
export function appOrigin(env: Bindings, requestUrl: string): string {
  return new URL(URL.canParse(env.PUBLIC_URL) ? env.PUBLIC_URL : requestUrl)
    .origin
}

/** Whether a browser sent this from the app itself: the origin the request came to, or `PUBLIC_URL`. */
export function fromOwnOrigin(c: Context<AppEnv>): boolean {
  const origin = c.req.header('origin')
  if (!origin) return false
  if (origin === new URL(c.req.url).origin) return true
  return (
    URL.canParse(c.env.PUBLIC_URL) &&
    origin === new URL(c.env.PUBLIC_URL).origin
  )
}
