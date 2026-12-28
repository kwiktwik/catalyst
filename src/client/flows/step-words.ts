import type { Field } from '../../worker/channels/types'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { conditionTextIn, durationLabel } from '../../worker/flows/words'
import { sendHoursWords } from '../../worker/send-hours'

/** The parts of a flow in words, for the builder and the approval page. */

/** What a step's words need of a channel and of its kind. */
export type StepChannel = { id: string; name: string; kind: string }
export type StepKind = { kind: string; messageFields: Field[] }

/** Whether an event takes in someone who is inside already. */
export const entryLabels: Record<FlowDraft['entry'], string> = {
  once_at_a_time: 'Once at a time',
  every_time: 'Every time',
}

/** Whether a person has one run, or one for each value of a property. */
export const keyWords = (key: string | undefined): string =>
  key === undefined ? 'Person' : `Value of ${key}`

/** How long someone who entered cannot enter again. */
export const reentryWords = (seconds: number | undefined): string =>
  seconds === undefined ? 'At once' : `After ${durationLabel(seconds)}`

/** How many of the people who would enter get nothing. */
export const holdoutWords = (percent: number | undefined): string =>
  percent === undefined ? 'Nobody' : `${percent}% of people`

/** "order_paid within 7 days" */
export const goalWords = (goal: FlowDraft['goal']): string =>
  goal
    ? `${goal.event || 'Not chosen'} within ${goal.days === 1 ? '1 day' : `${goal.days ?? '?'} days`}`
    : 'None'

/** Whether the messages of a flow count for the cap of the product. */
export const capWords = (notCounted: true | undefined): string =>
  notCounted ? 'Not counted, and not stopped by it' : 'Counted'

/** The first words a message says: its template's name, or its first text. */
export function messageText(
  message: Record<string, unknown>,
  kind: StepKind | undefined,
): string {
  for (const { key } of kind?.messageFields ?? []) {
    const value = message[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/** A step in one line, and more about it below. */
export function stepWords(
  step: DraftStep,
  channels: StepChannel[],
  kinds: StepKind[],
  /** All steps of the flow: a condition calls a message by its number. */
  all: DraftStep[],
): { title: string; detail: string | null } {
  switch (step.type) {
    case 'wait':
      return {
        title: step.seconds ? `Wait ${durationLabel(step.seconds)}` : 'Wait',
        detail: null,
      }
    case 'message': {
      const channel = channels.find((one) => one.id === step.channel_id)
      const kind = kinds.find((one) => one.kind === channel?.kind)
      const text = messageText(step.message, kind)
      return {
        title: `Message · ${channel?.name ?? 'no channel'}`,
        detail:
          [
            text,
            step.transactional && 'Transactional',
            step.send_hours && sendHoursWords(step.send_hours),
          ]
            .filter(Boolean)
            .join(' · ') || null,
      }
    }
    case 'condition':
      return {
        title:
          step.all.length === 0
            ? 'If'
            : `If ${step.all.map(conditionTextIn(all)).join(' and ')}`,
        detail: null,
      }
    case 'end':
      return { title: 'End', detail: null }
  }
}
