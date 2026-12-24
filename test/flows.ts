import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import { call } from './api'
import { insertRow } from './retention'
import type { Setup } from './rules'

/** Helpers for the flow tests (KWIK-2174): the session API with the preview feature on, and rows of the flow tables. */

export const flowsOn = { ...env, PREVIEW_FEATURES: 'flows' }

export type Owner = Pick<Setup, 'session' | 'productId'>

export type FlowJson = {
  id: string
  name: string
  status: string
  draft: { steps: { id: string }[] }
  tested_at: string | null
  revision: number
}

export type Problem = { step_id: string | null; field: string; message: string }

/** One request below `/api/products/<id>/flows`. */
export function flowCall(
  owner: Owner,
  method: string,
  path = '',
  body?: unknown,
): Promise<Response> {
  return call(method, `/api/products/${owner.productId}/flows${path}`, {
    session: owner.session,
    env: flowsOn,
    body,
  })
}

export async function createFlowOk(
  owner: Owner,
  draft?: unknown,
  name = 'Cart reminder',
): Promise<FlowJson> {
  const response = await flowCall(owner, 'POST', '', { name, draft })
  if (response.status !== 201) {
    throw new Error(
      `create flow answered ${response.status}: ${await response.text()}`,
    )
  }
  return ((await response.json()) as { flow: FlowJson }).flow
}

export async function checkOk(owner: Owner, flowId: string) {
  const response = await flowCall(owner, 'GET', `/${flowId}/check`)
  expect(response.status).toBe(200)
  return (await response.json()) as {
    problems: Problem[]
    warnings: { step_id: string; message: string }[]
    revision: number
  }
}

export async function problemsOf(
  owner: Owner,
  draft: unknown,
): Promise<Problem[]> {
  const { id } = await createFlowOk(owner, draft)
  const { problems } = await checkOk(owner, id)
  // So a test can make as many as it likes.
  expect((await flowCall(owner, 'DELETE', `/${id}`)).status).toBe(200)
  return problems
}

export const wait = (id: string, seconds: number | null = 60) => ({
  id,
  type: 'wait',
  seconds,
})

export const end = (id: string) => ({ id, type: 'end' })

/** One row in `flow_versions`, `flow_runs` and `flow_run_steps`, as publishing and running a flow will write them. */
export async function seedRun(
  productId: string,
  flowId: string,
  userId: string,
): Promise<void> {
  const id = crypto.randomUUID()
  const now = Date.now()
  await insertRow('flow_versions', {
    id: `version_${id}`,
    product_id: productId,
    flow_id: `${flowId}_${id}`,
    number: 1,
    definition: '{}',
    created_at: now,
  })
  await insertRow('flow_runs', {
    id: `run_${id}`,
    product_id: productId,
    flow_id: flowId,
    version_id: `version_${id}`,
    event_id: `evt_${id}`,
    user_id: userId,
    entry: 'once_at_a_time',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  await insertRow('flow_run_steps', {
    run_id: `run_${id}`,
    step_id: 's1',
    product_id: productId,
    user_id: userId,
    result: 'done',
    created_at: now,
  })
}
