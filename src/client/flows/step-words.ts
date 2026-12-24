import type { Field } from '../../worker/channels/types'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { conditionText, durationLabel } from '../../worker/flows/words'

/** The parts of a flow in words, for the builder and the approval page. */

/** What a step's words need of a channel and of its kind. */
export type StepChannel = { id: string; name: string; kind: string }
export type StepKind = { kind: string; messageFields: Field[] }

/** Whether an event takes in someone who is inside already. */
export const entryLabels: Record<FlowDraft['entry'], string> = {
  once_at_a_time: 'Once at a time',
  every_time: 'Every time',
}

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
        detail: text === '' ? null : text,
      }
    }
    case 'condition':
      return {
        title:
          step.all.length === 0
            ? 'If'
            : `If ${step.all.map(conditionText).join(' and ')}`,
        detail: null,
      }
    case 'end':
      return { title: 'End', detail: null }
  }
}
