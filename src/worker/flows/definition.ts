import { type FlowEntry, flowEntries } from '../db/schema'
import { limits } from '../limits'
import type { Condition, Scalar } from '../pipeline/match'
import type { SendHours } from '../send-hours'
import { Refusal } from '../services/refusal'
import type { Goal } from './holdout'

/**
 * What a flow is (docs/FLOWS.md): one trigger, nested steps and exit events,
 * as JSON. A draft has the same shape as a finished flow, but may have gaps:
 * `readShape` finds only what could not be stored or shown, and
 * `check.ts` finds the rest.
 */

/**
 * One thing to look at, as typed so far. `event` makes it an `EventCondition`,
 * `message` a `MessageCondition` and `medium` a `ReachCondition`.
 */
export type DraftCondition = {
  path?: string
  event?: string
  message?: string
  medium?: string
  /** Of a `ReachCondition`. */
  transactional?: true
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
      /** Hours after the first try at which it is tried again when the provider says "not now" (`retry-hours.ts`). */
      retry_hours?: number[]
      /** Outside these hours it waits (`send-hours.ts`). A time or zone not chosen yet is `''`. */
      send_hours?: SendHours
      /** An unsubscribe from marketing does not stop it (docs/UNSUBSCRIBE.md). Left out: a marketing message. */
      transactional?: true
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
  /**
   * One property, like `properties.order_id`: the person has a run per value of
   * it, and only events with the same value end or change one (`key.ts`).
   */
  key?: string
  /** Someone who entered cannot enter again for so long, however that ended. */
  no_reentry_seconds?: number
  /** Its messages do not count for the cap of the product, and the cap does not stop them (`message-cap.ts`). */
  not_counted?: true
  /** So many of a hundred people who would enter get nothing (`holdout.ts`). */
  holdout_percent?: number
  /** What the People view counts on both sides. Days not entered yet are `null`. */
  goal?: { event: string; days: number | null }
  steps: DraftStep[]
}

export const stepTypes = ['wait', 'message', 'condition', 'end'] as const

export const eventOps = ['happened', 'not_happened'] as const

/** Whether the person did this event since entering the flow. */
export type EventCondition = { event: string; op: (typeof eventOps)[number] }

export const messageOps = [
  'sent',
  'not_sent',
  'delivered',
  'not_delivered',
  'read',
  'not_read',
] as const

export type MessageOp = (typeof messageOps)[number]

/** What became of an earlier message of the same flow: the id of its step. */
export type MessageCondition = { message: string; op: MessageOp }

/**
 * Whether the person has an address on the medium, and nothing stops a
 * marketing message to it, or with `transactional` a transactional one.
 */
export type ReachCondition = {
  medium: string
  op: 'reachable'
  transactional?: true
}

export type StepCondition =
  Condition | EventCondition | MessageCondition | ReachCondition

export type FlowStep =
  | { id: string; type: 'wait'; seconds: number }
  | {
      id: string
      type: 'message'
      channel_id: string
      message: Record<string, unknown>
      retry_hours?: number[]
      send_hours?: SendHours
      transactional?: true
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
  key?: string
  no_reentry_seconds?: number
  not_counted?: true
  holdout_percent?: number
  goal?: Goal
  steps: FlowStep[]
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Something that keeps a draft from being stored. */
export type ShapeProblem = {
  code: 'invalid_draft' | 'repeated_step_id'
  /** `null` for the trigger and the exit events, and for a step without a usable id. */
  step_id: string | null
  /** The part of it. For a step without a usable id it starts with where the step is, like `steps.2.id`. `''`: all of it. */
  field: string
  message: string
}

/** Notes one problem; the reader goes on with a gap in its place. */
type Note = (field: string, message: string) => void

function readList(raw: unknown, problem: () => void): unknown[] {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw
  problem()
  return []
}

function readText(raw: unknown, problem: () => void): string {
  if (raw == null) return ''
  if (typeof raw === 'string') return raw.trim()
  problem()
  return ''
}

function readCondition(item: unknown, problem: () => void): DraftCondition {
  if (!isObject(item)) {
    problem()
    return {}
  }
  let wrong = false
  const bad = () => {
    wrong = true
  }
  const condition: DraftCondition = {}
  for (const key of ['path', 'event', 'message', 'medium', 'op'] as const) {
    if (item[key] != null) condition[key] = readText(item[key], bad)
  }
  if (item.transactional === true) condition.transactional = true
  else if (item.transactional != null && item.transactional !== false) bad()
  const { value } = item
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    condition.value = value
  } else if (value != null) bad()
  if (!wrong) return condition
  problem()
  return {}
}

function readConditions(
  raw: unknown,
  field: string,
  note: Note,
): DraftCondition[] {
  return readList(raw, () => note(field, 'send the conditions as a list.')).map(
    (item, index) =>
      readCondition(item, () =>
        note(
          `${field}.${index}`,
          'send each condition as { path, op, value }, { event, op }, { message, op } or { medium, op, transactional }, with text, a number, true or false as the value.',
        ),
      ),
  )
}

function readMessage(raw: unknown, note: Note): DraftMessage {
  if (raw == null) return {}
  const problem = (field: string) =>
    note(
      field,
      'send the message as a JSON object whose values are text or lists of text.',
    )
  if (!isObject(raw)) {
    problem('message')
    return {}
  }
  const message: DraftMessage = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) continue
    const isList =
      Array.isArray(value) && value.every((item) => typeof item === 'string')
    if (typeof value === 'string' || isList) {
      message[key] = value as string | string[]
    } else problem(`message.${key}`)
  }
  return message
}

/** No ladder and an empty one are the same: the key is left out. */
function readRetryHours(raw: unknown, note: Note): { retry_hours?: number[] } {
  if (raw == null) return {}
  if (!Array.isArray(raw) || raw.some((hour) => typeof hour !== 'number')) {
    note('retry_hours', 'send the retry hours as a list of numbers.')
    return {}
  }
  return raw.length > 0 ? { retry_hours: raw } : {}
}

/** `null` is no allowed hours: the key is left out. */
function readSendHours(raw: unknown, note: Note): { send_hours?: SendHours } {
  if (raw == null) return {}
  const problem = () =>
    note(
      'send_hours',
      'send the allowed hours as { from, to, time_zone, time_zone_trait }.',
    )
  if (!isObject(raw)) {
    problem()
    return {}
  }
  const trait = readText(raw.time_zone_trait, problem)
  return {
    send_hours: {
      from: readText(raw.from, problem),
      to: readText(raw.to, problem),
      time_zone: readText(raw.time_zone, problem),
      ...(trait === '' ? {} : { time_zone_trait: trait }),
    },
  }
}

/** `false` is a marketing message, as without it: the key is left out. */
function readTransactional(raw: unknown, note: Note): { transactional?: true } {
  if (raw == null || raw === false) return {}
  if (raw === true) return { transactional: true }
  note('transactional', 'send transactional as true or false.')
  return {}
}

const stepIdPattern = /^[A-Za-z0-9_-]+$/

/**
 * Reads a draft as far as it can be read, with everything that keeps it from
 * being stored. What could not be read is a gap in `draft`, and a step without
 * a usable id has the place where it is, like `steps.2`, as its id.
 */
export function readShape(raw: unknown): {
  draft: FlowDraft
  problems: ShapeProblem[]
} {
  const problems: ShapeProblem[] = []
  const refuse = (field: string, message: string) => {
    problems.push({ code: 'invalid_draft', step_id: null, field, message })
  }
  const seen = new Set<string>()

  function readSteps(list: unknown, place: string, level: number): DraftStep[] {
    const items = readList(list, () =>
      refuse(place, 'Send the steps as a list.'),
    )
    // More levels than a flow may have steps cannot come to anything, and this reads itself.
    if (items.length > 0 && level > limits.stepsPerFlow) {
      refuse(place, 'The steps are nested too deep.')
      return []
    }
    return items.map((item, index) =>
      readStep(item, `${place}.${index}`, level),
    )
  }

  function readStep(item: unknown, place: string, level: number): DraftStep {
    if (!isObject(item)) {
      refuse(place, 'Send each step as a JSON object.')
      return { id: place, type: 'end' }
    }
    const { type } = item
    const known =
      typeof item.id === 'string' &&
      item.id.length <= limits.stepId.max &&
      stepIdPattern.test(item.id)
    const id = known ? (item.id as string) : place
    if (!known) {
      refuse(
        `${place}.id`,
        `Give every step an id of at most ${limits.stepId.max} letters, digits, "_" or "-".`,
      )
    } else if (seen.has(id)) {
      problems.push({
        code: 'repeated_step_id',
        step_id: id,
        field: 'id',
        message: `Two steps have the id ${id}. Give every step its own.`,
      })
    }
    seen.add(id)
    const note: Note = (field, message) => {
      problems.push({
        code: 'invalid_draft',
        step_id: known ? id : null,
        field: known ? field : `${place}.${field}`,
        message: `Step ${id}: ${message}`,
      })
    }
    switch (type) {
      case 'wait': {
        const seconds = item.seconds ?? null
        if (seconds === null || typeof seconds === 'number') {
          return { id, type, seconds }
        }
        note('seconds', 'send the wait as a number of seconds.')
        return { id, type, seconds: null }
      }
      case 'message':
        return {
          id,
          type,
          channel_id:
            readText(item.channel_id, () =>
              note('channel_id', 'send the channel as its id.'),
            ) || null,
          message: readMessage(item.message, note),
          ...readRetryHours(item.retry_hours, note),
          ...readSendHours(item.send_hours, note),
          ...readTransactional(item.transactional, note),
        }
      case 'condition':
        return {
          id,
          type,
          all: readConditions(item.all, 'all', note),
          yes: readSteps(item.yes, `${place}.yes`, level + 1),
          no: readSteps(item.no, `${place}.no`, level + 1),
        }
      case 'end':
        return { id, type }
      default:
        note('type', 'the type is wait, message, condition or end.')
        return { id, type: 'end' }
    }
  }

  const draft: FlowDraft = {
    trigger: { event: '', conditions: [] },
    entry: 'once_at_a_time',
    exit_events: [],
    steps: [],
  }
  if (!isObject(raw)) {
    refuse('', 'Send the draft as a JSON object.')
    return { draft, problems }
  }
  const trigger = raw.trigger ?? {}
  if (!isObject(trigger)) {
    refuse('trigger', 'Send the trigger as { event, conditions }.')
  }
  const entry = raw.entry ?? 'once_at_a_time'
  if ((flowEntries as readonly unknown[]).includes(entry)) {
    draft.entry = entry as FlowEntry
  } else refuse('entry', `The entry is ${flowEntries.join(' or ')}.`)
  const eventText = (value: unknown, field: string) =>
    readText(value, () => refuse(field, 'Send each event as its name.'))
  if (isObject(trigger)) {
    draft.trigger = {
      event: eventText(trigger.event, 'trigger.event'),
      conditions: readConditions(
        trigger.conditions,
        'trigger.conditions',
        refuse,
      ),
    }
  }
  draft.exit_events = readList(raw.exit_events, () =>
    refuse('exit_events', 'Send the exit events as a list of names.'),
  ).map((name, index) => eventText(name, `exit_events.${index}`))
  const key = readText(raw.key, () =>
    refuse('key', 'Send the key as the path of one property.'),
  )
  if (key !== '') draft.key = key
  const noReentry = raw.no_reentry_seconds ?? null
  if (typeof noReentry === 'number') draft.no_reentry_seconds = noReentry
  else if (noReentry !== null) {
    refuse('no_reentry_seconds', 'Send no_reentry_seconds as a number.')
  }
  const notCounted = raw.not_counted ?? false
  if (typeof notCounted !== 'boolean') {
    refuse('not_counted', 'Send not_counted as true or false.')
  } else if (notCounted) draft.not_counted = true
  // 0 is no holdout, as without it: the key is left out.
  const holdout = raw.holdout_percent ?? 0
  if (typeof holdout !== 'number') {
    refuse('holdout_percent', 'Send holdout_percent as a number.')
  } else if (holdout !== 0) draft.holdout_percent = holdout
  const goal = raw.goal ?? null
  if (isObject(goal)) {
    const days = goal.days ?? null
    if (days !== null && typeof days !== 'number') {
      refuse('goal', 'Send the days of the goal as a number.')
    } else draft.goal = { event: eventText(goal.event, 'goal.event'), days }
  } else if (goal !== null) refuse('goal', 'Send the goal as { event, days }.')
  draft.steps = readSteps(raw.steps, 'steps', 1)
  const size = new TextEncoder().encode(JSON.stringify(draft)).length
  if (size > limits.flowDraftBytes) {
    refuse(
      'size',
      `A flow is at most ${limits.flowDraftBytes / 1024} KB. Shorten its messages.`,
    )
  }
  return { draft, problems }
}

/**
 * The draft to store. What is missing stays a gap, and keys a flow does not
 * have are left out; a value of the wrong type or a repeated step id is refused.
 */
export function readDraft(raw: unknown): FlowDraft {
  const { draft, problems } = readShape(raw)
  const [first] = problems
  if (!first) return draft
  throw new Refusal(
    400,
    first.code,
    first.message,
    first.step_id === null ? undefined : { step_id: first.step_id },
  )
}
