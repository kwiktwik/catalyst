import type { Bindings } from '../env'
import type { FlowDraft } from '../flows/definition'
import { type Condition, storedConditions } from '../pipeline/match'
import { parseObject } from '../rule-check'
import type { Actor } from './changes'
import { createFlow, readFlow } from './flows'
import { Refusal } from './refusal'
import { requireRule } from './rule-writes'
import { flowFrom, type RuleRow } from './rules'

/**
 * A rule becomes a flow (docs/FLOWS.md, "A rule becomes a flow"). Here only the
 * draft is made: the rule goes on as it is until a person publishes it
 * (`pipeline/converted.ts`).
 */

function unreadable(): Refusal {
  return new Refusal(
    409,
    'rule_unreadable',
    'The conditions of this rule cannot be read, so it starts nothing. Set them again, then convert it.',
  )
}

/** `conditionsOf` reads what it cannot read as none; a flow without conditions would take everyone. */
function conditionsOrRefuse(row: RuleRow): Condition[] {
  try {
    const parsed = storedConditions.safeParse(JSON.parse(row.conditions))
    if (parsed.success) return parsed.data
  } catch {
    // Not JSON.
  }
  throw unreadable()
}

/** What the rule does, as a flow: it takes every event, as a rule does. */
function draftFrom(row: RuleRow): FlowDraft {
  return {
    trigger: { event: row.eventName, conditions: conditionsOrRefuse(row) },
    entry: 'every_time',
    exit_events: row.unlessEvent === null ? [] : [row.unlessEvent],
    steps: [
      ...(row.waitSeconds > 0
        ? [{ id: 'wait', type: 'wait' as const, seconds: row.waitSeconds }]
        : []),
      {
        id: 'message',
        type: 'message',
        channel_id: row.channelId,
        // Checked by `createFlow`, like every draft.
        message: parseObject(row.message) as Record<string, string>,
        ...(row.retryHours === null
          ? {}
          : { retry_hours: JSON.parse(row.retryHours) as number[] }),
        ...(row.transactional ? { transactional: true as const } : {}),
      },
    ],
  }
}

/** The draft made from the rule. A rule has one: asked again, it answers with that one. */
export async function convertRule(
  env: Bindings,
  productId: string,
  actor: Actor,
  ruleId: string,
) {
  const row = await requireRule(env, productId, ruleId)
  const existing = async () => {
    const flow = await flowFrom(env, productId, ruleId)
    return (
      flow && { flow: await readFlow(env, productId, flow.id), made: false }
    )
  }
  const before = await existing()
  if (before) return before
  const body = { name: row.name, draft: draftFrom(row) }
  try {
    const flow = await createFlow(env, productId, actor, body, {
      sourceRuleId: ruleId,
      keepsParts: true,
    })
    return { flow, made: true }
  } catch (error) {
    // Two clicks at once: the other one made it.
    const other = await existing()
    if (other) return other
    throw error
  }
}
