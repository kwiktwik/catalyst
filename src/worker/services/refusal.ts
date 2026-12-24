import type { ContentfulStatusCode } from 'hono/utils/http-status'

/**
 * A request a service function says no to. `/api` answers it as
 * `{ error: { code, message } }` with `status` (`app.ts`), and `/mcp` as a tool
 * error with the same code and sentence and what to do next (`mcp/tool.ts`).
 */
export class Refusal extends Error {
  readonly status: ContentfulStatusCode
  readonly code: string
  /** More fields for the answer's `error`, when the screen needs them. */
  readonly details: object | undefined

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    details?: object,
  ) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

/** A field that does not have the shape or the value it needs. `field` is what the screen puts the sentence next to. */
export function invalid(field: string, message: string): Refusal {
  return new Refusal(400, `invalid_${field}`, message)
}

export function notFound(message: string): Refusal {
  return new Refusal(404, 'not_found', message)
}

/** Filters that do not have the shape the list takes. */
export function invalidQuery(): Refusal {
  return new Refusal(400, 'invalid_query', 'The filters are not valid.')
}

export function invalidBefore(name = 'before'): Refusal {
  return new Refusal(
    400,
    `invalid_${name}`,
    `The "${name}" cursor is not one this list gave out. Load the list again.`,
  )
}

/** Reads `<ms>.<rest>`, the cursor of the lists that are sorted by time. The number has no dot, so the first one splits. `name` is what the address calls it. */
export function timeCursor(
  raw: string | undefined,
  name = 'before',
): [number, string] | null {
  if (raw === undefined) return null
  const match = /^(\d{1,16})\.(.+)$/s.exec(raw)
  if (!match?.[1] || !match[2]) throw invalidBefore(name)
  return [Number(match[1]), match[2]]
}
