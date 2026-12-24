import type { Page } from '@playwright/test'
import { expect } from './helpers'
import { api } from './rules-setup'

/** The agent's side of a spec: a key made by the person, and one tool call with it as an agent makes it. */

export async function agentKey(
  page: Page,
  productId: string,
  access: 'read' | 'build',
): Promise<string> {
  const made = await api<{ secret: string }>(
    page,
    'POST',
    `/api/products/${productId}/agent-keys`,
    { name: 'Claude Code', access },
  )
  expect(made.status).toBe(201)
  return made.body.secret
}

export async function callTool(
  page: Page,
  key: string,
  name: string,
  input = {},
) {
  const response = await page.request.post('/mcp', {
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: input },
    },
  })
  return { status: response.status(), text: await response.text() }
}

/** The JSON a tool answered with. */
export async function toolJson(
  page: Page,
  key: string,
  name: string,
  input = {},
): Promise<Record<string, unknown>> {
  const { text } = await callTool(page, key, name, input)
  // One JSON body, or the same as a stream of events.
  const line = text.split('\n').find((one) => one.startsWith('data: {'))
  const answer = JSON.parse(line ? line.slice('data: '.length) : text) as {
    result: { content: { text: string }[] }
  }
  return JSON.parse(answer.result.content[0]?.text ?? '{}')
}
