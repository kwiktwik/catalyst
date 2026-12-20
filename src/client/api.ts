import { type ClientResponse, hc } from 'hono/client'
import type { SuccessStatusCode } from 'hono/utils/http-status'
import type { ApiType } from '../worker/app'

/** The typed client of `/api`. */
export const api = hc<ApiType>('/api')

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

function errorFrom(status: number, body: unknown): ApiError {
  if (
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    typeof body.error === 'object' &&
    body.error !== null &&
    'code' in body.error &&
    'message' in body.error &&
    typeof body.error.code === 'string' &&
    typeof body.error.message === 'string'
  ) {
    return new ApiError(status, body.error.code, body.error.message)
  }
  return new ApiError(
    status,
    'unexpected',
    'Something went wrong. Try again in a moment.',
  )
}

type OkBody<R> =
  R extends ClientResponse<infer T, infer S, 'json'>
    ? S extends SuccessStatusCode
      ? T
      : never
    : never

/** Awaits an `hc` call and returns its success body, or throws `ApiError` with the server's sentence. */
export async function unwrap<R extends ClientResponse<unknown, number>>(
  request: Promise<R>,
): Promise<OkBody<R>> {
  let response: R
  try {
    response = await request
  } catch {
    throw new ApiError(
      0,
      'network',
      'Catalyst could not be reached. Check your connection and try again.',
    )
  }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw errorFrom(response.status, body)
  return body as OkBody<R>
}

/** Which form field an error code belongs next to. Codes not listed go under the form's button. */
export function errorField(error: ApiError): string | null {
  if (error.code.startsWith('invalid_') && error.code !== 'invalid_body') {
    if (error.code === 'invalid_credentials') return 'password'
    return error.code.slice('invalid_'.length)
  }
  if (error.code === 'email_taken') return 'email'
  if (error.code === 'key_limit') return 'name'
  return null
}
