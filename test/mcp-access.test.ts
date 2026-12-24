import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { call, createKeyOk, createProduct, login } from './api'
import {
  agentKeysPath,
  connectMcp,
  createAgentKeyOk,
  mcpFor,
  rawMcp,
} from './mcp'

/** KWIK-2171 5.1, 5.3, 5.8 and 5.10: who gets into `/mcp`, and what stands next to it. */

async function newOwner() {
  const { session } = await login()
  return { session, productId: await createProduct(session) }
}

async function expectInvalidKey(response: Response) {
  expect(response.status).toBe(401)
  expect(response.headers.get('content-type')).toContain('application/json')
  const challenge = response.headers.get('www-authenticate')
  if (env.AGENTS_SIGN_IN)
    expect(challenge).toMatch(/^Bearer .*resource_metadata=/)
  else expect(challenge).toBe('Bearer')
  expect(await response.json()).toMatchObject({
    error: { code: 'invalid_key' },
  })
}

it('5.1: no key, a wrong key, a session cookie and a write key all get 401 in JSON', async () => {
  const { session, productId } = await newOwner()
  const writeKey = await createKeyOk(session, productId)
  await expectInvalidKey(await rawMcp({}))
  await expectInvalidKey(await rawMcp({}, { method: 'GET' }))
  await expectInvalidKey(await rawMcp({}, { session }))
  for (const key of [writeKey.secret, `ca_${'x'.repeat(43)}`, 'ca_', session]) {
    await expectInvalidKey(await rawMcp({ authorization: `Bearer ${key}` }))
  }
})

it('5.1: an agent key opens /mcp only, not /api or /v1', async () => {
  const owner = await newOwner()
  const { secret } = await createAgentKeyOk(owner)
  const headers = { authorization: `Bearer ${secret}` }
  const api = await call('GET', `/api/products/${owner.productId}/rules`, {
    headers,
  })
  expect(api.status).toBe(401)
  expect((await call('GET', '/v1/ping', { headers })).status).toBe(401)
})

it('5.3: a revoked key is refused on the very next call, and so is the key of a deleted product', async () => {
  const owner = await newOwner()
  const { key, secret } = await createAgentKeyOk(owner)
  const second = await createAgentKeyOk(owner)
  const mcp = await connectMcp(secret)
  expect((await mcp.tool('check_setup')).isError).toBe(false)
  await call('DELETE', agentKeysPath(owner.productId, key.id), {
    session: owner.session,
  })
  await expect(mcp.tool('check_setup')).rejects.toThrow()
  await expectInvalidKey(await rawMcp({ authorization: `Bearer ${secret}` }))

  const other = await connectMcp(second.secret)
  expect((await other.tool('check_setup')).isError).toBe(false)
  await call('DELETE', `/api/products/${owner.productId}`, {
    session: owner.session,
  })
  await expectInvalidKey(
    await rawMcp({ authorization: `Bearer ${second.secret}` }),
  )
})

it('5.8: over the limit the answer is 429 and says to wait a minute, by key', async () => {
  const { key, secret } = await createAgentKeyOk(await newOwner())
  const asked: string[] = []
  const response = await rawMcp(
    { authorization: `Bearer ${secret}` },
    {
      env: {
        ...env,
        AGENT_LIMITER: {
          limit: async ({ key }: { key: string }) => {
            asked.push(key)
            return { success: false }
          },
        } as RateLimit,
      },
    },
  )
  expect(asked).toEqual([key.id])
  expect(response.status).toBe(429)
  expect(response.headers.get('retry-after')).toBe('60')
  const { error } = (await response.json()) as {
    error: { code: string; message: string }
  }
  expect(error.code).toBe('rate_limited')
  expect(error.message).toContain('Wait a minute')
})

it('5.1: a call answers in JSON, and names the server', async () => {
  const { secret } = await createAgentKeyOk(await newOwner())
  const response = await rawMcp(
    { authorization: `Bearer ${secret}` },
    {
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'raw', version: '1' },
        },
      },
    },
  )
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('"name":"catalyst"')
})

it('5.1: a list of messages, broken JSON, a huge body and GET are refused in JSON', async () => {
  const { secret } = await createAgentKeyOk(await newOwner())
  const headers = { authorization: `Bearer ${secret}` }
  const one = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const batch = await rawMcp(headers, { body: [one, one] })
  expect(batch.status).toBe(400)
  expect(await batch.json()).toMatchObject({ error: { code: 'invalid_body' } })
  const broken = await call('POST', '/mcp', { headers, form: '{' })
  expect(broken.status).toBe(400)
  const huge = await rawMcp(headers, {
    body: { ...one, params: { x: 'x'.repeat(256 * 1024) } },
  })
  expect(huge.status).toBe(413)
  const get = await rawMcp(headers, { method: 'GET' })
  expect(get.status).toBe(405)
  expect(await get.json()).toMatchObject({
    error: { code: 'method_not_allowed' },
  })
})

it('5.1: /.well-known and paths under /mcp answer 404 in JSON', async () => {
  for (const path of [
    '/.well-known/oauth-protected-resource',
    // What is there with browser sign-in: test/sign-in.test.ts.
    ...(env.AGENTS_SIGN_IN
      ? []
      : [
          '/.well-known/oauth-protected-resource/mcp',
          '/.well-known/oauth-authorization-server',
        ]),
    '/mcp/sse',
  ]) {
    const response = await call('GET', path)
    expect(response.status, path).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: 'not_found' },
    })
  }
})

it('5.10: /llms.txt names both ways in and every tool, for an agent with no key', async () => {
  const response = await call('GET', '/llms.txt')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/plain')
  const text = await response.text()
  expect(text).toContain(`${env.PUBLIC_URL}/v1/track`)
  expect(text).toContain(`${env.PUBLIC_URL}/mcp`)
  const { client } = await mcpFor(await newOwner())
  for (const { name } of (await client.listTools()).tools) {
    expect(text).toContain(`\`${name}\``)
  }
})
