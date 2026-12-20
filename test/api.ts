import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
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
  body?: unknown
  /** The `catalyst_session` cookie value. */
  session?: string
  headers?: Record<string, string>
  ip?: string
  env?: Cloudflare.Env
}

/** One request through the Worker's own `fetch`, as the browser or a customer's server sends it. */
export async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers)
  if (!headers.has('origin') && method !== 'GET') headers.set('origin', origin)
  headers.set('cf-connecting-ip', options.ip ?? newIp())
  if (options.session) {
    headers.set('cookie', `catalyst_session=${options.session}`)
  }
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = JSON.stringify(options.body)
  }
  const ctx = createExecutionContext()
  const response = await worker.fetch(
    new Request(`${origin}${path}`, { method, headers, body }),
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

export type Account = { email: string; password: string; session: string }

export async function signup(
  email = newEmail(),
  password = 'correct horse battery',
): Promise<Account> {
  const response = await call('POST', '/api/auth/signup', {
    body: { email, password },
  })
  if (response.status !== 201) {
    throw new Error(`signup answered ${response.status}`)
  }
  const session = sessionFrom(response)
  if (!session) throw new Error('signup set no session cookie')
  return { email, password, session }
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
