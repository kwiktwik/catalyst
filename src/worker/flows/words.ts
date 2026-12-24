import type { Condition } from '../pipeline/match'
import type { DraftCondition } from './definition'

/** A wait and a condition in words, the same on the screens and for agents. */

export const opLabels: { op: Condition['op']; label: string }[] = [
  { op: 'eq', label: 'is' },
  { op: 'neq', label: 'is not' },
  { op: 'gt', label: 'is more than' },
  { op: 'gte', label: 'is at least' },
  { op: 'lt', label: 'is less than' },
  { op: 'lte', label: 'is at most' },
  { op: 'contains', label: 'contains' },
  { op: 'exists', label: 'is set' },
  { op: 'not_exists', label: 'is not set' },
]

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/** "2 hours", "1 day 6 hours". */
export function durationLabel(seconds: number): string {
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const parts = [
    days ? plural(days, 'day') : '',
    hours ? plural(hours, 'hour') : '',
    minutes ? plural(minutes, 'minute') : '',
    rest ? plural(rest, 'second') : '',
  ].filter(Boolean)
  return parts.join(' ')
}

/** `traits.plan is "pro"`, `app_opened has not happened since entering`. */
export function conditionText(condition: DraftCondition): string {
  const { path, event, op, value } = condition
  if (event !== undefined) {
    return `${event || 'an event'} has ${op === 'not_happened' ? 'not ' : ''}happened since entering`
  }
  const words = opLabels.find((one) => one.op === op)?.label ?? op ?? 'is'
  const shown = typeof value === 'string' ? `"${value}"` : value
  return [path || 'something', words, shown].filter((x) => x != null).join(' ')
}
