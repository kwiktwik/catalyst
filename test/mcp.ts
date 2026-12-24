import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { call, origin } from './api'
import { type Owner, signIn } from './sign-in'
import worker from './worker-entry'

/** Helpers for the MCP tests (KWIK-2171): agent keys, and the official MCP client talking to the Worker's own `fetch`. */

export type AgentKey = {
  id: string
  name: string
  last4: string | null
  access: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
  expires_at: string | null
}

export function agentKeysPath(productId: string, keyId?: string): string {
  const base = `/api/products/${productId}/agent-keys`
  return keyId ? `${base}/${keyId}` : base
}

export function createAgentKey(
  owner: Owner,
  body: Record<string, unknown> = { name: 'Claude', access: 'read' },
): Promise<Response> {
  return call('POST', agentKeysPath(owner.productId), {
    session: owner.session,
    body,
  })
}

export type Access = 'read' | 'build'

export async function agentsOf(owner: Owner): Promise<AgentKey[]> {
  const response = await call('GET', agentKeysPath(owner.productId), {
    session: owner.session,
  })
  return ((await response.json()) as { keys: AgentKey[] }).keys
}

/**
 * An agent of this product and what it sends to `/mcp`: a key, or in the
 * project `signed-in` the token of a browser sign-in. So every suite that
 * starts here is about both.
 */
export async function createAgentKeyOk(
  owner: Owner,
  access: Access = 'read',
): Promise<{ key: AgentKey; secret: string }> {
  if (env.AGENTS_SIGN_IN) {
    const before = new Set((await agentsOf(owner)).map(({ id }) => id))
    const { access_token } = await signIn(owner, access)
    const key = (await agentsOf(owner)).find(({ id }) => !before.has(id))
    if (!key) throw new Error('the sign-in added no agent')
    return { key, secret: access_token }
  }
  const response = await createAgentKey(owner, { name: 'Claude', access })
  if (response.status !== 201) {
    throw new Error(`create agent key answered ${response.status}`)
  }
  return (await response.json()) as { key: AgentKey; secret: string }
}

/** One raw request to `/mcp`, for the answers a client library would hide. */
export function rawMcp(
  headers: Record<string, string>,
  {
    method = 'POST',
    body = { jsonrpc: '2.0', id: 1, method: 'tools/list' } as unknown,
    session,
    env: workerEnv,
  }: {
    method?: string
    body?: unknown
    session?: string
    env?: Cloudflare.Env
  } = {},
): Promise<Response> {
  return call(method, '/mcp', {
    headers: {
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: method === 'POST' ? body : undefined,
    session,
    env: workerEnv,
  })
}

export type ToolAnswer = {
  isError: boolean
  text: string
  json: Record<string, unknown>
}

export type Mcp = {
  client: Client
  tool(name: string, input?: Record<string, unknown>): Promise<ToolAnswer>
}

/** The MCP client, connected with this key. */
export async function connectMcp(
  secret: string,
  workerEnv: Cloudflare.Env = env,
): Promise<Mcp> {
  const client = new Client({ name: 'catalyst-test', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { authorization: `Bearer ${secret}` } },
      fetch: async (input, init) => {
        const ctx = createExecutionContext()
        const response = await worker.fetch(
          new Request(input, init),
          workerEnv,
          ctx,
        )
        await waitOnExecutionContext(ctx)
        return response
      },
    }),
  )
  return {
    client,
    async tool(name, input = {}) {
      const answer = await client.callTool({ name, arguments: input })
      const [content] = answer.content as { type: string; text: string }[]
      const text = content?.text ?? ''
      return {
        isError: answer.isError === true,
        text,
        json: JSON.parse(text) as Record<string, unknown>,
      }
    },
  }
}

/** A new agent key of this product, and the client on it. */
export async function mcpFor(
  owner: Owner,
  access: Access = 'read',
): Promise<Mcp> {
  return connectMcp((await createAgentKeyOk(owner, access)).secret)
}
