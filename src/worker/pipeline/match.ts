import { z } from 'zod'
import { limits } from '../limits'

/**
 * Rule conditions (PRD section 6, "Rules"). All must hold.
 *
 * - `eq`, `neq`: exact, for strings, numbers and booleans (`1` is not `"1"`).
 * - `gt`, `gte`, `lt`, `lte`: numbers only; false for anything else.
 * - `contains`: a substring of a string, or a member of an array.
 * - `exists`: present and not `null`. `not_exists`: its opposite.
 * - A missing path is false for every op except `neq` and `not_exists`.
 */

export const conditionOps = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'exists',
  'not_exists',
] as const

export type ConditionOp = (typeof conditionOps)[number]

export type Scalar = string | number | boolean

export type Condition = {
  /** `properties.<key>…` or `traits.<key>…`. */
  path: string
  op: ConditionOp
  /** Absent for `exists` and `not_exists`. */
  value?: Scalar
}

export const conditionPath = /^(properties|traits)(\.[^.\s]+)+$/

/** What a stored rule's `conditions` column holds. Checked again when read, so a bad row matches nothing. */
export const storedConditions = z.array(
  z.object({
    path: z.string().regex(conditionPath),
    op: z.enum(conditionOps),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  }),
)

/** An event that happened this long before it arrived (an import of history) starts no rule. */
export function tooOld(occurredAt: number, receivedAt: number): boolean {
  return receivedAt - occurredAt > limits.eventAgeThatMayStartRuleMs
}

export type MatchInput = {
  properties: Record<string, unknown>
  traits: Record<string, unknown>
}

/** The value at `properties.a.b` or `traits.a`, or `undefined` when the path is missing. */
export function valueAt(input: MatchInput, path: string): unknown {
  const [root, ...keys] = path.split('.')
  let current: unknown = root === 'properties' ? input.properties : input.traits
  for (const key of keys) {
    if (typeof current !== 'object' || current === null) return undefined
    if (!Object.hasOwn(current, key)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function isScalar(value: unknown): value is Scalar {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
}

function equal(actual: unknown, expected: Scalar | undefined): boolean {
  return isScalar(actual) && actual === expected
}

function compare(
  actual: unknown,
  expected: Scalar | undefined,
  test: (a: number, b: number) => boolean,
): boolean {
  return (
    typeof actual === 'number' &&
    typeof expected === 'number' &&
    Number.isFinite(actual) &&
    Number.isFinite(expected) &&
    test(actual, expected)
  )
}

export function conditionHolds(
  condition: Condition,
  input: MatchInput,
): boolean {
  const actual = valueAt(input, condition.path)
  const expected = condition.value
  if (actual === undefined) {
    return condition.op === 'neq' || condition.op === 'not_exists'
  }
  switch (condition.op) {
    case 'eq':
      return equal(actual, expected)
    case 'neq':
      return !equal(actual, expected)
    case 'gt':
      return compare(actual, expected, (a, b) => a > b)
    case 'gte':
      return compare(actual, expected, (a, b) => a >= b)
    case 'lt':
      return compare(actual, expected, (a, b) => a < b)
    case 'lte':
      return compare(actual, expected, (a, b) => a <= b)
    case 'contains':
      if (typeof actual === 'string') {
        return typeof expected === 'string' && actual.includes(expected)
      }
      if (Array.isArray(actual)) {
        return actual.some((item) => equal(item, expected))
      }
      return false
    case 'exists':
      return actual !== null
    case 'not_exists':
      return actual === null
  }
}
