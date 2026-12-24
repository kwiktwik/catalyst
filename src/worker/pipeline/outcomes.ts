import { z } from 'zod'
import { limits } from '../limits'
import {
  type Condition,
  conditionHolds,
  conditionOps,
  type MatchInput,
  valueAt,
} from './match'

/**
 * What an event did, kept in `events.outcomes` (docs/EVENTS.md): one entry per
 * enabled rule on its name. `null` in the column means "not recorded", an
 * empty list means that no rule listened.
 */

const outcome = z.discriminatedUnion('result', [
  z.object({ result: z.literal('matched'), rule_id: z.string() }),
  z.object({
    result: z.literal('condition_failed'),
    rule_id: z.string(),
    /** The first condition that did not hold. Absent when the rule's conditions cannot be read. */
    path: z.string().optional(),
    op: z.enum(conditionOps).optional(),
    /** The value found, as JSON text, shortened. Absent when there was none. */
    found: z.string().optional(),
    /** The value needed, as JSON text, shortened. Absent for `exists` and `not_exists`. */
    needed: z.string().optional(),
  }),
  /** The whole event: it happened too long before it arrived to start any rule. */
  z.object({ result: z.literal('too_old') }),
  /** What did not fit. */
  z.object({ result: z.literal('more'), count: z.number() }),
])

export type Outcome = z.infer<typeof outcome>

type RuleOutcome = Extract<Outcome, { rule_id: string }>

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

/** The result of one rule. `conditions` is `null` when the stored ones cannot be read; such a rule matches nothing. */
export function ruleOutcome(
  ruleId: string,
  conditions: Condition[] | null,
  input: MatchInput,
): RuleOutcome {
  if (conditions === null) {
    return { result: 'condition_failed', rule_id: ruleId }
  }
  const failed = conditions.find(
    (condition) => !conditionHolds(condition, input),
  )
  if (!failed) return { result: 'matched', rule_id: ruleId }
  const found = valueAt(input, failed.path)
  return {
    result: 'condition_failed',
    rule_id: ruleId,
    path: shortened(failed.path, limits.outcomeValueChars),
    op: failed.op,
    ...(found === undefined ? {} : { found: valueText(found) }),
    ...(failed.value === undefined ? {} : { needed: valueText(failed.value) }),
  }
}

/**
 * The outcomes after this run of the consumer. A run may be a redelivery or a
 * replay of the same `event_id`, so it only adds a rule or turns a result to
 * `matched`, never the reverse.
 *
 * `delivered` names the rules that already made a message for this event. They
 * matched, also when nothing was recorded then or they no longer listen.
 */
export function mergeOutcomes(
  stored: Outcome[] | null,
  delivered: string[],
  now: RuleOutcome[] | 'too_old',
): Outcome[] {
  const rules = new Map<string, RuleOutcome>()
  let unlisted = 0
  for (const item of stored ?? []) {
    if ('rule_id' in item) rules.set(item.rule_id, item)
    if (item.result === 'more') unlisted = item.count
  }
  const listed = rules.size
  for (const ruleId of delivered) {
    rules.set(ruleId, { result: 'matched', rule_id: ruleId })
  }
  for (const item of now === 'too_old' ? [] : now) {
    if (item.result === 'matched' || !rules.has(item.rule_id)) {
      rules.set(item.rule_id, item)
    }
  }
  if (rules.size === 0) {
    const tooOld = stored
      ? stored.some((item) => item.result === 'too_old')
      : now === 'too_old'
    return tooOld ? [{ result: 'too_old' }] : []
  }
  // A rule that was cut off last time and is known again is no longer unlisted.
  return capped(
    [...rules.values()],
    Math.max(0, unlisted - (rules.size - listed)),
  )
}

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/** `matched` first, then as many as fit `limits.outcomesBytes`, then how many more there are. */
function capped(rules: RuleOutcome[], unlisted: number): Outcome[] {
  const ordered = [
    ...rules.filter((item) => item.result === 'matched'),
    ...rules.filter((item) => item.result !== 'matched'),
  ]
  const more = (count: number): Outcome[] =>
    count > 0 ? [{ result: 'more', count }] : []
  // The brackets, and the longest "more" with its comma.
  const room = limits.outcomesBytes - 2 - bytes(more(999_999)[0]) - 1
  const kept: Outcome[] = []
  let used = 0
  for (const item of ordered) {
    used += bytes(item) + 1
    if (used > room) break
    kept.push(item)
  }
  return [...kept, ...more(ordered.length - kept.length + unlisted)]
}
