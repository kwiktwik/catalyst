import { type FlowEntry, flowEntries } from '../db/schema'
import { limits } from '../limits'
import type { Condition, Scalar } from '../pipeline/match'
import { Refusal } from '../services/refusal'

/**
 * What a flow is (docs/FLOWS.md): one trigger, nested steps and exit events,
 * as JSON. A draft has the same shape as a finished flow, but may have gaps:
 * `readDraft` refuses only what could not be stored or shown, and
 * `check.ts` finds the rest.
 */

/** One value to look at, as typed so far. `event` makes it an `EventCondition`. */
export type DraftCondition = {
  path?: string
  event?: string
  op?: string
  value?: Scalar
}

type DraftMessage = Record<string, string | string[]>

export type DraftStep =
  | { id: string; type: 'wait'; seconds: number | null }
  | {
      id: string
      type: 'message'
      channel_id: string | null
      message: DraftMessage
    }
  | {
      id: string
      type: 'condition'
      all: DraftCondition[]
      yes: DraftStep[]
      no: DraftStep[]
    }
  | { id: string; type: 'end' }

export type FlowDraft = {
  trigger: { event: string; conditions: DraftCondition[] }
  entry: FlowEntry
  exit_events: string[]
  steps: DraftStep[]
}

export const eventOps = ['happened', 'not_happened'] as const

/** Whether the person did this event since entering the flow. */
export type EventCondition = { event: string; op: (typeof eventOps)[number] }

export type StepCondition = Condition | EventCondition

export type FlowStep =
  | { id: string; type: 'wait'; seconds: number }
  | {
      id: string
      type: 'message'
      channel_id: string
      message: Record<string, unknown>
    }
  | {
      id: string
      type: 'condition'
      all: StepCondition[]
      yes: FlowStep[]
      no: FlowStep[]
    }
  | { id: string; type: 'end' }

/** A flow without gaps: what a check makes of a draft that has no problems. */
export type Flow = {
  trigger: { event: string; conditions: Condition[] }
  entry: FlowEntry
  exit_events: string[]
  steps: FlowStep[]
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function refuse(message: string, stepId?: string): Refusal {
  return new Refusal(
    400,
    'invalid_draft',
    stepId === undefined ? message : `Step ${stepId}: ${message}`,
    stepId === undefined ? undefined : { step_id: stepId },
  )
}

function readList(raw: unknown, problem: () => Refusal): unknown[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw problem()
  return raw
}

function readText(raw: unknown, problem: () => Refusal): string {
  if (raw == null) return ''
  if (typeof raw !== 'string') throw problem()
  return raw.trim()
}

function readConditions(raw: unknown, stepId?: string): DraftCondition[] {
  return readList(raw, () =>
    refuse('send the conditions as a list.', stepId),
  ).map((item) => {
    const problem = () =>
      refuse(
        'send each condition as { path, op, value } or { event, op }, with text, a number, true or false as the value.',
        stepId,
      )
    if (!isObject(item)) throw problem()
    const condition: DraftCondition = {}
    for (const key of ['path', 'event', 'op'] as const) {
      if (item[key] != null) condition[key] = readText(item[key], problem)
    }
    const { value } = item
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      condition.value = value
    } else if (value != null) throw problem()
    return condition
  })
}

function readMessage(raw: unknown, stepId: string): DraftMessage {
  if (raw == null) return {}
  const problem = () =>
    refuse(
      'send the message as a JSON object whose values are text or lists of text.',
      stepId,
    )
  if (!isObject(raw)) throw problem()
  const message: DraftMessage = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) continue
    const isList =
      Array.isArray(value) && value.every((item) => typeof item === 'string')
    if (typeof value !== 'string' && !isList) throw problem()
    message[key] = value as string | string[]
  }
  return message
}

const stepIdPattern = /^[A-Za-z0-9_-]+$/

function readSteps(raw: unknown, seen: Set<string>, level: number) {
  const list = readList(raw, () => refuse('Send the steps as a list.'))
  // More levels than a flow may have steps cannot come to anything, and this reads itself.
  if (list.length > 0 && level > limits.stepsPerFlow) {
    throw refuse('The steps are nested too deep.')
  }
  return list.map((item) => readStep(item, seen, level))
}

function readStep(raw: unknown, seen: Set<string>, level: number): DraftStep {
  if (!isObject(raw)) throw refuse('Send each step as a JSON object.')
  const { id, type } = raw
  if (
    typeof id !== 'string' ||
    id.length > limits.stepId.max ||
    !stepIdPattern.test(id)
  ) {
    throw refuse(
      `Give every step an id of at most ${limits.stepId.max} letters, digits, "_" or "-".`,
    )
  }
  if (seen.has(id)) {
    throw new Refusal(
      400,
      'repeated_step_id',
      `Two steps have the id ${id}. Give every step its own.`,
      { step_id: id },
    )
  }
  seen.add(id)
  switch (type) {
    case 'wait': {
      const seconds = raw.seconds ?? null
      if (seconds !== null && typeof seconds !== 'number') {
        throw refuse('send the wait as a number of seconds.', id)
      }
      return { id, type, seconds }
    }
    case 'message':
      return {
        id,
        type,
        channel_id:
          readText(raw.channel_id, () =>
            refuse('send the channel as its id.', id),
          ) || null,
        message: readMessage(raw.message, id),
      }
    case 'condition':
      return {
        id,
        type,
        all: readConditions(raw.all, id),
        yes: readSteps(raw.yes, seen, level + 1),
        no: readSteps(raw.no, seen, level + 1),
      }
    case 'end':
      return { id, type }
    default:
      throw refuse('the type is wait, message, condition or end.', id)
  }
}

/**
 * The draft to store. What is missing stays a gap, and keys a flow does not
 * have are left out; a value of the wrong type or a repeated step id is refused.
 */
export function readDraft(raw: unknown): FlowDraft {
  if (!isObject(raw)) throw refuse('Send the draft as a JSON object.')
  const trigger = raw.trigger ?? {}
  if (!isObject(trigger)) {
    throw refuse('Send the trigger as { event, conditions }.')
  }
  const entry = raw.entry ?? 'once_at_a_time'
  if (!(flowEntries as readonly unknown[]).includes(entry)) {
    throw refuse(`The entry is ${flowEntries.join(' or ')}.`)
  }
  const eventText = (value: unknown) =>
    readText(value, () => refuse('Send each event as its name.'))
  const draft: FlowDraft = {
    trigger: {
      event: eventText(trigger.event),
      conditions: readConditions(trigger.conditions),
    },
    entry: entry as FlowEntry,
    exit_events: readList(raw.exit_events, () =>
      refuse('Send the exit events as a list of names.'),
    ).map(eventText),
    steps: readSteps(raw.steps, new Set(), 1),
  }
  const size = new TextEncoder().encode(JSON.stringify(draft)).length
  if (size > limits.flowDraftBytes) {
    throw refuse(
      `A flow is at most ${limits.flowDraftBytes / 1024} KB. Shorten its messages.`,
    )
  }
  return draft
}
