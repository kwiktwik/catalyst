import { call, origin } from './api'

/** Browser sign-in for agents, as a client and a person's browser do it: every step is one request to the Worker's own `fetch`. */

export type Owner = { session: string; productId: string }

export const callback = 'http://localhost:7777/callback'

const encoder = new TextEncoder()

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

/** Dynamic client registration, as Claude Code does it. */
export async function register(
  metadata: Record<string, unknown> = {},
): Promise<string> {
  const response = await call('POST', '/oauth/register', {
    body: {
      client_name: 'Claude',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...metadata,
    },
  })
  if (response.status !== 201) {
    throw new Error(
      `register answered ${response.status} ${await response.text()}`,
    )
  }
  return ((await response.json()) as { client_id: string }).client_id
}

export type Request = { path: string; verifier: string; clientId: string }

/** The address a client opens in the browser. */
export async function authorizeRequest(
  clientId: string,
  more: Record<string, string> = {},
): Promise<Request> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = base64Url(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', encoder.encode(verifier)),
    ),
  )
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: callback,
    state: 'state-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${origin}/mcp`,
    ...more,
  })
  return { path: `/oauth/authorize?${query}`, verifier, clientId }
}

export type Page = {
  response: Response
  html: string
  handle: string
  /** What the browser sends back: the session, and the page's own cookie. */
  cookie: string
}

/** The person opens it, logged in. */
export async function openPage(path: string, session: string): Promise<Page> {
  const response = await call('GET', path, { session })
  const html = await response.text()
  const own = response.headers
    .getSetCookie()
    .map((line) => line.split(';')[0])
    .filter((line) => line?.startsWith('__Host-'))
  return {
    response,
    html,
    handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? '',
    cookie: [`catalyst_session=${session}`, ...own].join('; '),
  }
}

/** The person presses a button on it. */
export function answer(
  { cookie, handle }: Pick<Page, 'cookie' | 'handle'>,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return call('POST', '/oauth/authorize', {
    headers: { cookie, ...headers },
    form: new URLSearchParams({ handle, ...fields }).toString(),
  })
}

/** Where the answer sends the browser. */
export function sentTo(response: Response): URL {
  const location = response.headers.get('location')
  if (response.status !== 302 || !location) {
    throw new Error(`the answer was ${response.status}, no redirect`)
  }
  return new URL(location, origin)
}

export function token(fields: Record<string, string>): Promise<Response> {
  return call('POST', '/oauth/token', {
    form: new URLSearchParams(fields).toString(),
  })
}

export type Tokens = {
  access_token: string
  refresh_token: string
  expires_in: number
  scope: string
}

export function exchange(
  { verifier, clientId }: Request,
  code: string,
): Promise<Response> {
  return token({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: callback,
  })
}

export function refresh(clientId: string, refreshToken: string) {
  return token({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
  })
}

/** The whole way, from nothing to tokens. */
export async function signIn(
  owner: Owner,
  access: string,
  clientId?: string,
): Promise<Tokens & { clientId: string }> {
  const request = await authorizeRequest(clientId ?? (await register()))
  const page = await openPage(request.path, owner.session)
  const to = sentTo(
    await answer(page, {
      decision: 'allow',
      product: owner.productId,
      access,
    }),
  )
  const response = await exchange(request, to.searchParams.get('code') ?? '')
  if (response.status !== 200) {
    throw new Error(
      `token answered ${response.status} ${await response.text()}`,
    )
  }
  return { ...((await response.json()) as Tokens), clientId: request.clientId }
}
