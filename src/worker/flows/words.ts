import type { Condition } from '../pipeline/match'
import type { DraftCondition, DraftStep, MessageOp } from './definition'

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

export const messageOpLabels: { op: MessageOp; label: string }[] = [
  { op: 'sent', label: 'was sent' },
  { op: 'not_sent', label: 'was not sent' },
  { op: 'delivered', label: 'was delivered' },
  { op: 'not_delivered', label: 'was not delivered' },
  { op: 'read', label: 'was read' },
  { op: 'not_read', label: 'was not read' },
]

/** Every step in reading order, which is how the screens number them. */
export function stepsInOrder(steps: DraftStep[]): DraftStep[] {
  return steps.flatMap((step) =>
    step.type === 'condition'
      ? [step, ...stepsInOrder(step.yes), ...stepsInOrder(step.no)]
      : [step],
  )
}

/** "the message in step 2", with the steps of the whole flow. */
export function messageName(steps: DraftStep[], stepId: string): string {
  const at = stepsInOrder(steps).findIndex((step) => step.id === stepId)
  return at < 0 ? 'a message' : `the message in step ${at + 1}`
}

/** `conditionText` for a flow whose steps are known, so a message is called by its number. */
export const conditionTextIn =
  (steps: DraftStep[]) =>
  (condition: DraftCondition): string =>
    condition.event === undefined && condition.message !== undefined
      ? `${messageName(steps, condition.message)} ${messageOpLabels.find((one) => one.op === condition.op)?.label ?? 'was sent'}`
      : conditionText(condition)

/** `traits.plan is "pro"`, `app_opened has not happened since entering`. */
export function conditionText(condition: DraftCondition): string {
  const { path, event, message, medium, op, value } = condition
  if (event !== undefined) {
    return `${event || 'an event'} has ${op === 'not_happened' ? 'not ' : ''}happened since entering`
  }
  if (message !== undefined) return conditionTextIn([])(condition)
  if (medium !== undefined) {
    return `can be reached on ${medium || 'a channel'} with a ${condition.transactional ? 'transactional' : 'marketing'} message`
  }
  const words = opLabels.find((one) => one.op === op)?.label ?? op ?? 'is'
  const shown = typeof value === 'string' ? `"${value}"` : value
  return [path || 'something', words, shown].filter((x) => x != null).join(' ')
}
