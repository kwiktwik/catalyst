import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { testLoginCode } from './fake-auth'
import worker from './worker-entry'

export const origin = 'https://catalyst.test'

/**
 * A fresh caller IP. `AUTH_LIMITER` counts per IP, so every test that is not
 * about the limit gets its own and never sees `429`.
 */
export function newIp(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint8Array(3))
  return `10.${a}.${b}.${c}`
}

export function newEmail(): string {
  return `${crypto.randomUUID()}@example.com`
}

type CallOptions = {
  /** Sent as JSON. */
  body?: unknown
  /** Sent as it is, a form body, instead of `body`. */
  form?: string
  /** The `catalyst_session` cookie value. */
  session?: string
  headers?: Record<string, string>
  ip?: string
  env?: Cloudflare.Env
  /** Where the request goes. Default `origin`. */
  host?: string
}

/** One request through the Worker's own `fetch`, as the browser or a customer's server sends it. */
export async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Response> {
  const base = options.host ?? origin
  const headers = new Headers(options.headers)
  if (!headers.has('origin') && method !== 'GET') headers.set('origin', base)
  headers.set('cf-connecting-ip', options.ip ?? newIp())
  if (options.session) {
    headers.set('cookie', `catalyst_session=${options.session}`)
  }
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = JSON.stringify(options.body)
  } else if (options.form !== undefined) {
    headers.set('content-type', 'application/x-www-form-urlencoded')
    body = options.form
  }
  const ctx = createExecutionContext()
  const response = await worker.fetch(
    new Request(`${base}${path}`, { method, headers, body }),
    options.env ?? env,
    ctx,
  )
  await waitOnExecutionContext(ctx)
  return response
}

/** The `catalyst_session` value a response sets, or `null`. */
export function sessionFrom(response: Response): string | null {
  for (const line of response.headers.getSetCookie()) {
    const match = /^catalyst_session=([^;]*)/.exec(line)
    if (match?.[1]) return match[1]
  }
  return null
}

export type Account = { email: string; session: string }

/** Logs in through the `kwiktwik` provider (the fake common auth). The first login makes the account. */
export function loginWith(code: string, options: CallOptions = {}) {
  return call('POST', '/api/auth/login/kwiktwik', {
    ...options,
    body: { params: { thecurio_code: code } },
  })
}

export async function login(email = newEmail()): Promise<Account> {
  const response = await loginWith(testLoginCode(email))
  if (response.status !== 200) {
    throw new Error(`login answered ${response.status}`)
  }
  const session = sessionFrom(response)
  if (!session) throw new Error('login set no session cookie')
  return { email, session }
}

export async function createProduct(
  session: string,
  name = 'Shop',
): Promise<string> {
  const response = await call('POST', '/api/products', {
    session,
    body: { name },
  })
  if (response.status !== 201) {
    throw new Error(`create product answered ${response.status}`)
  }
  const { product } = (await response.json()) as { product: { id: string } }
  return product.id
}

export type CreatedKey = { id: string; secret: string; last4: string }

export async function createKey(
  session: string,
  productId: string,
  name = 'Server',
): Promise<Response> {
  return call('POST', `/api/products/${productId}/keys`, {
    session,
    body: { name },
  })
}

export async function createKeyOk(
  session: string,
  productId: string,
  name = 'Server',
): Promise<CreatedKey> {
  const response = await createKey(session, productId, name)
  if (response.status !== 201) {
    throw new Error(`create key answered ${response.status}`)
  }
  const body = (await response.json()) as {
    key: { id: string; last4: string }
    secret: string
  }
  return { id: body.key.id, secret: body.secret, last4: body.key.last4 }
}

export function ping(key?: string): Promise<Response> {
  return call('GET', '/v1/ping', {
    headers: key === undefined ? {} : { authorization: key },
  })
}
