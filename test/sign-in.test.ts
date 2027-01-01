import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { limits } from '../src/worker/limits'
import { call, createProduct, login, newIp, origin } from './api'
import {
  agentKeysPath,
  agentsOf,
  connectMcp,
  createAgentKey,
  rawMcp,
} from './mcp'
import {
  answer,
  authorizeRequest,
  callback,
  exchange,
  openPage,
  refresh,
  register,
  sentTo,
  signIn,
  token,
} from './sign-in'

/**
 * KWIK-2180: browser sign-in for agents. The suites of stages 5, 7 and 13 run
 * with agents that signed in too: the project `signed-in` in vitest.config.ts.
 */

async function newOwner(name = 'Shop') {
  const { session, email } = await login()
  return { session, email, productId: await createProduct(session, name) }
}

function active(agents: Awaited<ReturnType<typeof agentsOf>>) {
  return agents.filter((agent) => agent.revoked_at === null)
}

function checkSetup(accessToken: string) {
  return rawMcp({ authorization: `Bearer ${accessToken}` })
}

async function grants(): Promise<number> {
  return (await env.OAUTH_KV?.list({ prefix: 'grant:' }))?.keys.length ?? 0
}

it('14.1: from the address of /mcp alone to a connected agent', async () => {
  const owner = await newOwner('Tea shop')
  const refused = await rawMcp({})
  expect(refused.status).toBe(401)
  const resourceUrl = /resource_metadata="([^"]+)"/.exec(
    refused.headers.get('www-authenticate') ?? '',
  )?.[1]
  const resource = await call(
    'GET',
    new URL(resourceUrl ?? '', origin).pathname,
  )
  expect(await resource.json()).toMatchObject({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
  })
  const server = await call('GET', '/.well-known/oauth-authorization-server')
  expect(await server.json()).toMatchObject({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    code_challenge_methods_supported: ['S256'],
  })

  const request = await authorizeRequest(
    await register({ client_name: 'Claude Code (catalyst)' }),
  )
  // Nobody is logged in: the login comes first, and leads back here.
  const first = sentTo(await call('GET', request.path))
  expect(first.pathname).toBe('/login')
  expect(first.searchParams.get('next')).toBe(request.path)

  const page = await openPage(request.path, owner.session)
  expect(page.response.status).toBe(200)
  for (const said of [
    'Claude Code (catalyst)',
    '<strong>localhost</strong>, a program on this computer.',
    owner.email,
    'Tea shop',
    'value="read"',
    'value="build"',
  ]) {
    expect(page.html).toContain(said)
  }
  // The person chooses what it may do; nothing is chosen for them.
  expect(page.html).not.toMatch(/<(input|option)[^>]* (checked|selected)/)
  expect(await agentsOf(owner)).toEqual([])

  const to = sentTo(
    await answer(page, {
      decision: 'allow',
      product: owner.productId,
      access: 'build',
    }),
  )
  expect(to.href.startsWith(callback)).toBe(true)
  expect(to.searchParams.get('state')).toBe('state-1')
  const response = await exchange(request, to.searchParams.get('code') ?? '')
  expect(response.status).toBe(200)
  const tokens = (await response.json()) as {
    access_token: string
    refresh_token: string
  }

  const { json } = await (await connectMcp(tokens.access_token)).tool(
    'check_setup',
  )
  expect(json).toMatchObject({ product_id: owner.productId, access: 'build' })
  const [agent] = await agentsOf(owner)
  expect(agent).toMatchObject({
    name: 'Claude Code (catalyst)',
    access: 'build',
    last4: null,
    revoked_at: null,
  })
  expect(agent?.last_used_at).not.toBeNull()

  const log = await call('GET', `/api/products/${owner.productId}/changes`, {
    session: owner.session,
  })
  const { changes } = (await log.json()) as { changes: unknown[] }
  expect(changes[0]).toMatchObject({
    by: { type: 'person', name: owner.email },
    action: 'created',
    target: 'agent_key',
    details: { name: 'Claude Code (catalyst)' },
  })
  const { results } = await env.DB.prepare('SELECT * FROM agent_keys').all()
  expect(JSON.stringify(results)).not.toContain(tokens.access_token)
  expect(JSON.stringify(results)).not.toContain(tokens.refresh_token)
})

it('14.1: a person with no product yet names one on the page', async () => {
  const { session } = await login()
  const request = await authorizeRequest(await register())
  const page = await openPage(request.path, session)
  expect(page.html).toContain('What is your product called?')
  const nameless = await answer(page, { decision: 'allow', access: 'read' })
  expect(nameless.status).toBe(400)

  const to = sentTo(
    await answer(page, {
      decision: 'allow',
      access: 'read',
      product_name: 'First shop',
    }),
  )
  const response = await exchange(request, to.searchParams.get('code') ?? '')
  const { access_token } = (await response.json()) as { access_token: string }
  const { json } = await (await connectMcp(access_token)).tool('check_setup')
  expect(json.access).toBe('read')
  const list = await call('GET', '/api/products', { session })
  expect(await list.json()).toMatchObject({
    products: [{ id: json.product_id, name: 'First shop' }],
  })
})

it('14.2: the page cannot be framed or stored, and what the agent calls itself cannot break it', async () => {
  const owner = await newOwner()
  const request = await authorizeRequest(
    await register({
      client_name: '<img src=x onerror=alert(1)>\u202egnp',
      redirect_uris: ['https://agent.example.com/callback'],
    }),
    { redirect_uri: 'https://agent.example.com/callback' },
  )
  const { response, html } = await openPage(request.path, owner.session)
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; gnp')
  expect(html).not.toContain('<img')
  expect(html).not.toContain('\u202e')
  expect(html).toContain('<strong>agent.example.com</strong>.')
  expect(html).not.toContain('a program on this computer')
  expect(response.headers.get('x-frame-options')).toBe('DENY')
  const policy = response.headers.get('content-security-policy')
  expect(policy).toContain("frame-ancestors 'none'")
  expect(policy).toContain("default-src 'none'")
  expect(response.headers.get('cache-control')).toBe('no-store')
})

it('14.2: a forged, repeated or incomplete answer gives no access', async () => {
  const owner = await newOwner()
  const other = await newOwner()
  const request = await authorizeRequest(await register())
  const page = await openPage(request.path, owner.session)
  const allow = {
    decision: 'allow',
    product: owner.productId,
    access: 'read',
  }
  const before = await grants()

  const bad: [string, Response, number][] = [
    [
      'another site',
      await answer(page, allow, { origin: 'https://evil.example.com' }),
      403,
    ],
    ['no origin', await answer(page, allow, { origin: 'null' }), 403],
    [
      'no page cookie',
      await answer(
        { ...page, cookie: `catalyst_session=${owner.session}` },
        allow,
      ),
      400,
    ],
    ['no handle', await answer({ ...page, handle: '' }, allow), 400],
    [
      'logged out',
      await answer(
        { ...page, cookie: page.cookie.replace(owner.session, 'x') },
        allow,
      ),
      401,
    ],
    [
      'the product of someone else',
      await answer(page, { ...allow, product: other.productId }),
      400,
    ],
    ['no product', await answer(page, { ...allow, product: '' }), 400],
    ['no access', await answer(page, { ...allow, access: '' }), 400],
    [
      'an access that is none',
      await answer(page, { ...allow, access: 'approve' }),
      400,
    ],
  ]
  for (const [what, response, status] of bad) {
    expect(response.status, what).toBe(status)
    expect(response.headers.get('location'), what).toBeNull()
    expect(response.headers.get('x-frame-options'), what).toBe('DENY')
  }
  expect(await grants()).toBe(before)

  // The page still works, once.
  sentTo(await answer(page, allow))
  expect((await answer(page, allow)).status).toBe(400)
  expect(await grants()).toBe(before + 1)
})

it('A refused consent goes back to the agent as access_denied, and nothing is made', async () => {
  const owner = await newOwner()
  const request = await authorizeRequest(await register())
  const page = await openPage(request.path, owner.session)
  const before = await grants()
  const to = sentTo(await answer(page, { decision: 'cancel' }))
  expect(to.href.startsWith(callback)).toBe(true)
  expect(to.searchParams.get('error')).toBe('access_denied')
  expect(to.searchParams.get('state')).toBe('state-1')
  expect(to.searchParams.get('code')).toBeNull()
  expect(await grants()).toBe(before)
  expect(await agentsOf(owner)).toEqual([])
  const late = await answer(page, {
    decision: 'allow',
    product: owner.productId,
    access: 'read',
  })
  expect(late.status).toBe(400)
})

it('A wrong redirect or an unknown agent is shown on the page, and the browser is sent nowhere', async () => {
  const owner = await newOwner()
  const clientId = await register()
  const requests: Record<string, string>[] = [
    { redirect_uri: 'https://evil.example.com/callback' },
    { redirect_uri: 'http://localhost:7777/other' },
    { redirect_uri: 'javascript:alert(1)' },
    { redirect_uri: '' },
    { client_id: 'nobody' },
  ]
  for (const wrong of requests) {
    const { path } = await authorizeRequest(clientId, wrong)
    for (const response of [
      (await openPage(path, owner.session)).response,
      await call('GET', path),
    ]) {
      expect(response.status, JSON.stringify(wrong)).toBe(400)
      expect(response.headers.get('location')).toBeNull()
    }
  }
  const remote = await call('POST', '/oauth/register', {
    body: {
      client_name: 'Claude',
      redirect_uris: ['http://evil.example.com/callback'],
      token_endpoint_auth_method: 'none',
    },
  })
  expect(remote.status).toBe(400)

  // Without PKCE the address is known to be right, so the agent is told.
  const plain = await authorizeRequest(clientId, {
    code_challenge: '',
    code_challenge_method: '',
  })
  const told = sentTo((await openPage(plain.path, owner.session)).response)
  expect(told.href.startsWith(callback)).toBe(true)
  expect(told.searchParams.get('error')).toBe('invalid_request')
})

it('A code works once, with its own verifier', async () => {
  const owner = await newOwner()
  const request = await authorizeRequest(await register())
  const page = await openPage(request.path, owner.session)
  const code =
    sentTo(
      await answer(page, {
        decision: 'allow',
        product: owner.productId,
        access: 'read',
      }),
    ).searchParams.get('code') ?? ''
  const stolen = await exchange({ ...request, verifier: 'x'.repeat(43) }, code)
  expect(stolen.status).toBe(400)
  expect(await agentsOf(owner)).toEqual([])
  expect((await exchange(request, code)).status).toBe(200)
  expect((await exchange(request, code)).status).toBe(400)
  expect(await agentsOf(owner)).toHaveLength(1)
})

it('14.3: a revoked agent is refused on its next call and cannot come back with its refresh token', async () => {
  const owner = await newOwner()
  const tokens = await signIn(owner, 'read')
  expect((await checkSetup(tokens.access_token)).status).toBe(200)
  const [agent] = await agentsOf(owner)
  const revoked = await call(
    'DELETE',
    agentKeysPath(owner.productId, agent?.id),
    { session: owner.session },
  )
  expect(revoked.status).toBe(200)
  const refused = await checkSetup(tokens.access_token)
  expect(refused.status).toBe(401)
  expect(refused.headers.get('www-authenticate')).toContain(
    'error="invalid_token"',
  )
  expect((await refresh(tokens.clientId, tokens.refresh_token)).status).toBe(
    400,
  )
  // Its tokens are gone, not only refused.
  const { keys } = (await env.OAUTH_KV?.list()) ?? { keys: [] }
  const grantId = agent?.id.slice('agk_'.length) ?? ''
  expect(keys.filter(({ name }) => name.includes(grantId))).toEqual([])
})

it.each([
  [
    'its row says revoked',
    'UPDATE agent_keys SET revoked_at = 1 WHERE product_id = ?',
  ],
  ['its product is deleted', 'UPDATE products SET deleted_at = 1 WHERE id = ?'],
  ['it ran out', 'UPDATE agent_keys SET expires_at = 1 WHERE product_id = ?'],
])(
  '14.3: D1 alone decides, also while the tokens are still there: %s',
  async (_, statement) => {
    const owner = await newOwner()
    const tokens = await signIn(owner, 'read')
    await env.DB.prepare(statement).bind(owner.productId).run()
    expect((await checkSetup(tokens.access_token)).status).toBe(401)
    const response = await refresh(tokens.clientId, tokens.refresh_token)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' })
  },
)

it('A refresh gives a new token for the same agent and moves its end', async () => {
  const owner = await newOwner()
  const tokens = await signIn(owner, 'build')
  await env.DB.prepare(
    'UPDATE agent_keys SET expires_at = expires_at - 86400000 WHERE product_id = ?',
  )
    .bind(owner.productId)
    .run()
  const response = await refresh(tokens.clientId, tokens.refresh_token)
  expect(response.status).toBe(200)
  const next = (await response.json()) as { access_token: string }
  expect(next.access_token).not.toBe(tokens.access_token)
  const mcp = await connectMcp(next.access_token)
  expect((await mcp.tool('check_setup')).json).toMatchObject({
    product_id: owner.productId,
    access: 'build',
  })
  const agents = await agentsOf(owner)
  expect(agents).toHaveLength(1)
  const left = Date.parse(agents[0]?.expires_at ?? '') - Date.now()
  expect(left).toBeGreaterThan(limits.agentSignInMs - 60_000)
})

it('The same client again takes the place of its last sign-in on that product only', async () => {
  const owner = await newOwner()
  const second = {
    session: owner.session,
    productId: await createProduct(owner.session, 'Second'),
  }
  const first = await signIn(owner, 'read')
  const elsewhere = await signIn(second, 'read', first.clientId)
  const again = await signIn(owner, 'build', first.clientId)
  expect((await checkSetup(first.access_token)).status).toBe(401)
  expect((await checkSetup(again.access_token)).status).toBe(200)
  expect((await checkSetup(elsewhere.access_token)).status).toBe(200)
  expect(await agentsOf(owner)).toHaveLength(2)
  expect(active(await agentsOf(owner))).toMatchObject([{ access: 'build' }])
})

it('Sign-ins and keys share the limit of a product', async () => {
  const owner = await newOwner()
  const mine = await signIn(owner, 'read')
  while (
    active(await agentsOf(owner)).length < limits.activeAgentKeysPerProduct
  ) {
    expect((await createAgentKey(owner)).status).toBe(201)
  }
  const request = await authorizeRequest(await register())
  const page = await openPage(request.path, owner.session)
  const allow = { decision: 'allow', product: owner.productId, access: 'read' }
  const full = await answer(page, allow)
  expect(full.status).toBe(409)
  expect(await full.text()).toContain('Revoke one')
  expect((await createAgentKey(owner)).status).toBe(409)
  // The same agent again still fits, and one that ran out makes room.
  const again = await signIn(owner, 'build', mine.clientId)
  expect((await checkSetup(again.access_token)).status).toBe(200)
  await env.DB.prepare(
    'UPDATE agent_keys SET expires_at = 1 WHERE client_id = ?',
  )
    .bind(mine.clientId)
    .run()
  expect((await createAgentKey(owner)).status).toBe(201)
})

it('14.4: an agent key works next to it, and opens no sign-in path', async () => {
  const owner = await newOwner()
  const made = await createAgentKey(owner)
  const { secret } = (await made.json()) as { secret: string }
  expect((await checkSetup(secret)).status).toBe(200)
  const list = await call('GET', agentKeysPath(owner.productId), {
    session: owner.session,
  })
  expect(await list.json()).toMatchObject({ sign_in: true })
  const { path } = await authorizeRequest(await register())
  const asked = await call('GET', path, {
    headers: { authorization: `Bearer ${secret}` },
  })
  expect(sentTo(asked).pathname).toBe('/login')
})

const paths: [string, string][] = [
  ['GET', '/.well-known/oauth-authorization-server'],
  ['GET', '/.well-known/oauth-protected-resource/mcp'],
  ['GET', '/oauth/authorize?client_id=x'],
  ['POST', '/oauth/authorize'],
  ['POST', '/oauth/register'],
  ['POST', '/oauth/token'],
]

it('14.4: without the KV binding, or on another address, there are keys only and every sign-in path answers 404 in JSON', async () => {
  const owner = await newOwner()
  const { access_token } = await signIn(owner, 'read')
  const made = await createAgentKey(owner)
  const { secret } = (await made.json()) as { secret: string }
  const without = { ...env, OAUTH_KV: undefined }
  for (const where of [
    { env: without },
    { host: 'https://catalyst.workers.test' },
  ]) {
    for (const [method, path] of paths) {
      const response = await call(method, path, {
        ...where,
        session: owner.session,
      })
      expect(response.status, path).toBe(404)
      expect(await response.json(), path).toMatchObject({
        error: { code: 'not_found' },
      })
    }
    const list = await call('GET', agentKeysPath(owner.productId), {
      ...where,
      session: owner.session,
    })
    expect(await list.json()).toMatchObject({ sign_in: false })
    const refused = await call('POST', '/mcp', {
      ...where,
      headers: { authorization: `Bearer ${access_token}` },
      body: {},
    })
    expect(refused.status).toBe(401)
    expect(refused.headers.get('www-authenticate')).toBe('Bearer')
    const llms = await call('GET', '/llms.txt', where)
    expect(await llms.text()).not.toContain('OAuth')
  }
  const works = await rawMcp(
    { authorization: `Bearer ${secret}` },
    { env: without },
  )
  expect(works.status).toBe(200)
})

it('Only the six sign-in paths are there', async () => {
  for (const path of [
    '/oauth',
    '/oauth/x',
    '/.well-known/openid-configuration',
  ]) {
    const response = await call('GET', path)
    expect(response.status, path).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_found' },
    })
  }
  const nothing = await token({ grant_type: 'password' })
  expect(nothing.status).toBeGreaterThanOrEqual(400)
  expect(nothing.status).toBeLessThan(500)
})

it('Registering is limited by the caller’s network, apart from logging in', async () => {
  const asked: string[] = []
  const ip = newIp()
  const response = await call('POST', '/oauth/register', {
    ip,
    body: { client_name: 'x', redirect_uris: [callback] },
    env: {
      ...env,
      AUTH_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          asked.push(key)
          return { success: false }
        },
      } as RateLimit,
    },
  })
  expect(asked).toEqual([`register:${ip}`])
  expect(response.status).toBe(429)
})

it('KWIK-3023: after the product moved, its agent goes on, a code from before gives nothing, and a revoke forgets the old grant', async () => {
  const from = await newOwner()
  const to = await login()
  const agent = await signIn(from, 'read')
  // Allowed by the old owner, but not fetched before the move.
  const request = await authorizeRequest(await register())
  const late = sentTo(
    await answer(await openPage(request.path, from.session), {
      decision: 'allow',
      product: from.productId,
      access: 'build',
    }),
  )
  await call('POST', `/api/products/${from.productId}/move`, {
    session: from.session,
    body: { email: to.email, name: 'Shop' },
  })
  const offers = await call('GET', '/api/moves', { session: to.session })
  const { moves } = (await offers.json()) as { moves: { id: string }[] }
  const accepted = await call('POST', `/api/moves/${moves[0]?.id}/accept`, {
    session: to.session,
  })
  expect(accepted.status).toBe(200)

  const refused = await exchange(request, late.searchParams.get('code') ?? '')
  expect(refused.status).toBe(400)
  expect(await refused.json()).toMatchObject({ error: 'invalid_grant' })
  const mine = { session: to.session, productId: from.productId }
  const agents = await agentsOf(mine)
  expect(agents).toHaveLength(1)

  expect((await checkSetup(agent.access_token)).status).toBe(200)
  const again = await refresh(agent.clientId, agent.refresh_token)
  expect(again.status).toBe(200)
  const { access_token } = (await again.json()) as { access_token: string }
  expect((await checkSetup(access_token)).status).toBe(200)

  const before = await grants()
  const revoked = await call(
    'DELETE',
    agentKeysPath(from.productId, agents[0]?.id),
    { session: to.session },
  )
  expect(revoked.status).toBe(200)
  expect((await checkSetup(access_token)).status).toBe(401)
  expect(await grants()).toBe(before - 1)
})
