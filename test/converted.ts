import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import { call } from './api'
import {
  type FlowJson,
  flowCall,
  flowsOn,
  newFlowSetup,
  type Owner,
  publishOk,
  pump,
} from './flows'
import {
  createRuleOk,
  deliveryRows,
  expectedDeliveryId,
  type RuleBody,
  rulesPath,
  type Setup,
} from './rules'
import { trackOk } from './waits'

/** Helpers for a rule that becomes a flow (KWIK-2178). */

export const event = 'cart_abandoned'

export type Replacing = FlowJson & {
  replaces: { retired: boolean; messages_waiting: number } | null
}

export async function convert(
  owner: Owner,
  ruleId: string,
  status = 201,
): Promise<Replacing> {
  const response = await call(
    'POST',
    `${rulesPath(owner.productId, ruleId)}/convert`,
    { session: owner.session, env: flowsOn },
  )
  expect(response.status).toBe(status)
  return ((await response.json()) as { flow: Replacing }).flow
}

/** A rule on `event`, and the setup it is in. */
export async function newRule(more: Partial<RuleBody> = {}) {
  const setup = await newFlowSetup()
  const rule = await createRuleOk(setup, {
    event_name: event,
    channel_id: setup.channelId,
    message: { text: 'Come back' },
    ...more,
  })
  return { setup, rule }
}

/** A rule that a published flow took over. */
export async function newConverted(more: Partial<RuleBody> = {}) {
  const { setup, rule } = await newRule(more)
  const flow = await convert(setup, rule.id)
  await publishOk(setup, flow.id)
  return { setup, rule, flow }
}

export async function readReplacing(owner: Owner, flowId: string) {
  const response = await flowCall(owner, 'GET', `/${flowId}`)
  return ((await response.json()) as { flow: Replacing }).flow
}

/** One event of a person, all the way as far as it goes now. */
export async function happen(setup: Setup, userId: string, name = event) {
  const eventId = await trackOk(setup, { event: name, user_id: userId })
  const [body] = setup.queue.sent
  await pump(setup)
  return { eventId, body }
}

/** As if no Worker had looked at the event for flows yet. */
export function undecide(eventId: string) {
  return env.DB.prepare(
    'UPDATE events SET flows_decided_at = NULL, outcomes = NULL WHERE event_id = ?1',
  )
    .bind(eventId)
    .run()
}

export function ruleInD1(ruleId: string) {
  return env.DB.prepare(
    'SELECT enabled, retired_at, deleted_at FROM rules WHERE id = ?1',
  )
    .bind(ruleId)
    .first<{
      enabled: number
      retired_at: number | null
      deleted_at: number | null
    }>()
}

/** The row with the id the rule's message has for this event. */
export async function sharedRow(setup: Setup, ruleId: string, eventId: string) {
  const id = await expectedDeliveryId(ruleId, eventId)
  return (await deliveryRows(setup.productId)).find((row) => row.id === id)
}

/** The rule's own messages, as `sent` or `skipped flow_off`. */
export async function ruleMessages(setup: Setup, ruleId: string) {
  return (await deliveryRows(setup.productId))
    .filter(
      (row) => row.rule_id === ruleId && row.reason !== 'converted_to_flow',
    )
    .map((row) => [row.status, row.reason].filter(Boolean).join(' '))
}
