import { z } from 'zod'
import { limits } from '../limits'
import { hidden } from '../mask'
import type { Sensitive } from '../sensitive'
import {
  type Condition,
  conditionHolds,
  conditionOps,
  type MatchInput,
  valueAt,
} from './match'

/**
 * What an event did, kept in `events.outcomes` (docs/EVENTS.md): one entry per
 * enabled rule and per live flow on its name. `null` in the column means "not
 * recorded", an empty list means that nothing listened.
 */

const failedCondition = {
  /** The first condition that did not hold. Absent when the rule's conditions cannot be read. */
  path: z.string().optional(),
  op: z.enum(conditionOps).optional(),
  /** The value found, as JSON text, shortened. Absent when there was none. */
  found: z.string().optional(),
  /** The value needed, as JSON text, shortened. Absent for `exists` and `not_exists`. */
  needed: z.string().optional(),
}

const outcome = z.union([
  z.object({ result: z.literal('matched'), rule_id: z.string() }),
  z.object({
    result: z.literal('condition_failed'),
    rule_id: z.string(),
    ...failedCondition,
  }),
  /** It started the flow. */
  z.object({ result: z.literal('matched'), flow_id: z.string() }),
  z.object({
    result: z.literal('condition_failed'),
    flow_id: z.string(),
    ...failedCondition,
  }),
  /** The flow takes a person once at a time, and this one was inside. */
  z.object({ result: z.literal('already_in_flow'), flow_id: z.string() }),
  /** The flow does not take the person again yet (`no_reentry_seconds`). */
  z.object({ result: z.literal('entered_recently'), flow_id: z.string() }),
  /** The flow holds the person out (`holdout_percent`). */
  z.object({ result: z.literal('held_out'), flow_id: z.string() }),
  /** The whole event: it happened too long before it arrived to start any rule. */
  z.object({ result: z.literal('too_old') }),
  /** What did not fit. */
  z.object({ result: z.literal('more'), count: z.number() }),
])

export type Outcome = z.infer<typeof outcome>

type RuleOutcome = Extract<Outcome, { rule_id: string }>
export type FlowOutcome = Extract<Outcome, { flow_id: string }>
type ListenerOutcome = RuleOutcome | FlowOutcome

function listenerId(item: ListenerOutcome): string {
  return 'rule_id' in item ? item.rule_id : item.flow_id
}

const storedOutcomes = z.array(outcome)

/** The column as a list, or `null` when nothing (readable) was recorded. */
export function readOutcomes(raw: string | null): Outcome[] | null {
  if (raw === null) return null
  try {
    const parsed = storedOutcomes.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** At most `max` characters, never half of a surrogate pair. */
function shortened(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
}

/** JSON text of a value, so `"200"` and `200` stay apart. */
function valueText(value: unknown): string {
  const max = limits.outcomeValueChars
  return typeof value === 'string'
    ? JSON.stringify(shortened(value, max))
    : shortened(JSON.stringify(value), max)
}

/** For whoever reads it: dots for the value a sensitive property or trait had. What the condition asks for is the customer's own setting, and stays. */
export function shownOutcome<T extends Outcome>(
  outcome: T,
  sensitive: Sensitive,
): T {
  if (
    outcome.result !== 'condition_failed' ||
    outcome.path === undefined ||
    outcome.found === undefined ||
    outcome.found === 'null'
  ) {
    return outcome
  }
  // The value itself is not there any more, only its text.
  const found = sensitive.shows(outcome.path) ? outcome.found : hidden
  return { ...outcome, found }
}

function outcomeOf<Listener extends { rule_id: string } | { flow_id: string }>(
  listener: Listener,
  conditions: Condition[] | null,
  input: MatchInput,
) {
  if (conditions === null) {
    return { result: 'condition_failed' as const, ...listener }
  }
  const failed = conditions.find(
    (condition) => !conditionHolds(condition, input),
  )
  if (!failed) return { result: 'matched' as const, ...listener }
  const found = valueAt(input, failed.path)
  return {
    result: 'condition_failed' as const,
    ...listener,
    path: shortened(failed.path, limits.outcomeValueChars),
    op: failed.op,
    ...(found === undefined ? {} : { found: valueText(found) }),
    ...(failed.value === undefined ? {} : { needed: valueText(failed.value) }),
  }
}

/** The result of one rule. `conditions` is `null` when the stored ones cannot be read; such a rule matches nothing. */
export function ruleOutcome(
  ruleId: string,
  conditions: Condition[] | null,
  input: MatchInput,
): RuleOutcome {
  return outcomeOf({ rule_id: ruleId }, conditions, input)
}

/** The result of one flow's trigger. Whether the person is already inside shows only when the run is stored. */
export function flowOutcome(
  flowId: string,
  conditions: Condition[],
  input: MatchInput,
): FlowOutcome {
  return outcomeOf({ flow_id: flowId }, conditions, input)
}

/** A flow with a key takes in nobody for an event that has no value there (`flows/key.ts`). */
export function keyMissing(
  flowId: string,
  key: string,
  input: MatchInput,
): FlowOutcome {
  const found = valueAt(input, key)
  return {
    result: 'condition_failed',
    flow_id: flowId,
    path: shortened(key, limits.outcomeValueChars),
    op: 'exists',
    ...(found === undefined ? {} : { found: valueText(found) }),
  }
}

/**
 * The outcomes after this run of the consumer. A run may be a redelivery or a
 * replay of the same `event_id`, so it only adds a listener or turns a result
 * to `matched`, never the reverse. `now` holds rules or flows; the entries of
 * the other kind stay.
 *
 * `delivered` names the rules that already made a message for this event. They
 * matched, also when nothing was recorded then or they no longer listen.
 */
export function mergeOutcomes(
  stored: Outcome[] | null,
  delivered: string[],
  now: ListenerOutcome[] | 'too_old',
): Outcome[] {
  const listeners = new Map<string, ListenerOutcome>()
  let unlisted = 0
  for (const item of stored ?? []) {
    if ('rule_id' in item || 'flow_id' in item) {
      listeners.set(listenerId(item), item)
    }
    if (item.result === 'more') unlisted = item.count
  }
  const rulesListed = () =>
    [...listeners.values()].filter((item) => 'rule_id' in item).length
  const listed = rulesListed()
  for (const ruleId of delivered) {
    listeners.set(ruleId, { result: 'matched', rule_id: ruleId })
  }
  for (const item of now === 'too_old' ? [] : now) {
    const id = listenerId(item)
    if (item.result === 'matched' || !listeners.has(id)) {
      listeners.set(id, item)
    }
  }
  if (listeners.size === 0) {
    const tooOld = stored
      ? stored.some((item) => item.result === 'too_old')
      : now === 'too_old'
    return tooOld ? [{ result: 'too_old' }] : []
  }
  // A rule that was cut off last time and is known again is no longer unlisted.
  // A flow never was: its result is written once.
  return capped(
    [...listeners.values()],
    Math.max(0, unlisted - (rulesListed() - listed)),
  )
}

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/** `matched` first, then as many as fit `limits.outcomesBytes`, then how many more there are. */
function capped(items: ListenerOutcome[], unlisted: number): Outcome[] {
  const ordered = [
    ...items.filter((item) => item.result === 'matched'),
    ...items.filter((item) => item.result !== 'matched'),
  ]
  const more = (count: number): Outcome[] =>
    count > 0 ? [{ result: 'more', count }] : []
  // The brackets, and the longest "more" with its comma.
  const room = limits.outcomesBytes - 2 - bytes(more(999_999)[0]) - 1
  const kept: Outcome[] = []
  let used = 0
  for (const item of ordered) {
    used += bytes(item) + 1
    // It may be stored as `entered_recently` (`flow-events.ts`), which is longer.
    if ('flow_id' in item && item.result === 'matched') {
      used += 'entered_recently'.length - 'matched'.length
    }
    if (used > room) break
    kept.push(item)
  }
  return [...kept, ...more(ordered.length - kept.length + unlisted)]
}
