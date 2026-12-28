import { addressKind } from '../addresses'
import { type ChannelAdapter, getChannel, listMediums } from '../channels'
import { limits } from '../limits'
import type { Condition } from '../pipeline/match'
import {
  messageTemplateProblem,
  unsubscribeLinkProblem,
} from '../pipeline/message'
import { retryHoursProblem } from '../retry-hours'
import { sendHoursProblem } from '../send-hours'
import { checkFields } from '../services/channel-fields'
import type { ChannelRow } from '../services/channels'
import { Refusal } from '../services/refusal'
import { checkCondition } from '../services/rule-writes'
import {
  type DraftCondition,
  type DraftStep,
  type EventCondition,
  eventOps,
  type Flow,
  type FlowDraft,
  type FlowStep,
  type MessageCondition,
  messageOps,
  type ReachCondition,
  type StepCondition,
} from './definition'
import type { Goal } from './holdout'
import { keyProblem } from './key'
import { messagesBefore } from './walk'
import { messageName, stepsInOrder } from './words'

/**
 * The full check of a draft: everything that keeps it from being a flow, all at
 * once. It reads nothing; the caller brings the product's channels.
 */

export type FlowProblem = {
  /** The step to change. `null` for the trigger and the exit events. */
  step_id: string | null
  /** The part of it, like `seconds`, `message.text` or `all.0`. */
  field: string
  message: string
}

export type FlowWarning = {
  /** `null` for the trigger, the exit events and the key; `field` says which. */
  step_id: string | null
  field?: string
  message: string
}

/** A message step whose channel and fields are right, to be held against the provider's template. */
export type CheckedMessage = {
  stepId: string
  channel: ChannelRow
  adapter: ChannelAdapter
  message: Record<string, unknown>
  transactional: boolean
}

export type CheckedFlow = {
  /** In reading order. */
  problems: FlowProblem[]
  /** What a person should know, and may leave as it is. */
  warnings: FlowWarning[]
  /** `null` while there are problems. */
  flow: Flow | null
  messages: CheckedMessage[]
}

const dayS = 24 * 60 * 60

/** The sentence `run` refuses with, or `null`. */
function refusalOf(run: () => unknown): string | null {
  try {
    run()
    return null
  } catch (error) {
    if (error instanceof Refusal) return error.message
    throw error
  }
}

function eventNameProblem(name: string, missing: string): string | null {
  if (name === '') return missing
  return name.length > limits.eventName.max
    ? `An event name is at most ${limits.eventName.max} characters.`
    : null
}

/** Its path and its comparison are looked at apart, so both can be wrong at once. */
function checkValueCondition(
  raw: DraftCondition,
  index: number,
): Condition | string[] {
  const problems = [
    refusalOf(() => checkCondition({ path: raw.path, op: 'exists' }, index)),
    refusalOf(() => checkCondition({ ...raw, path: 'properties.x' }, index)),
  ].filter((message) => message !== null)
  return problems.length > 0 ? problems : checkCondition(raw, index)
}

function checkEventCondition(
  { event = '', op }: DraftCondition,
  index: number,
): EventCondition | string[] {
  const problems: string[] = []
  const name = eventNameProblem(event, 'Choose the event to look for.')
  if (name) problems.push(`Condition ${index + 1}: ${name}`)
  const known = eventOps.find((one) => one === op)
  if (!known) {
    problems.push(`Condition ${index + 1}: choose happened or not_happened.`)
  }
  return known && problems.length === 0 ? { event, op: known } : problems
}

/** The mediums a person can be reached on, as a condition names them. */
export const reachMediums = (): string[] =>
  listMediums().filter((medium) => addressKind(medium) !== null)

function checkReachCondition(
  { medium = '', op, transactional }: DraftCondition,
  index: number,
): ReachCondition | string[] {
  const problems: string[] = []
  if (!reachMediums().includes(medium)) {
    problems.push(
      medium === ''
        ? `Condition ${index + 1}: Choose where to reach the person.`
        : `Condition ${index + 1}: ${medium} is not one of ${reachMediums().join(', ')}.`,
    )
  }
  if (op !== 'reachable') {
    problems.push(`Condition ${index + 1}: the op of a medium is reachable.`)
  }
  return problems.length > 0
    ? problems
    : { medium, op: 'reachable', ...(transactional ? { transactional } : {}) }
}

/** Every step, the ones inside conditions included, in reading order. */
export function* allSteps(steps: DraftStep[]): Generator<DraftStep> {
  for (const step of steps) {
    yield step
    if (step.type !== 'condition') continue
    yield* allSteps(step.yes)
    yield* allSteps(step.no)
  }
}

/**
 * The messages a person can reach right after another one, with no wait
 * between: the two are sent at the same moment.
 */
function unorderedMessages(steps: DraftStep[]): string[] {
  const found: string[] = []
  /** `after`: a message was passed since the last wait. Answers it for the way out, `null` when nobody comes out. */
  const pass = (list: DraftStep[], start: boolean): boolean | null => {
    let after = start
    for (const step of list) {
      switch (step.type) {
        case 'wait':
          after = false
          break
        case 'message':
          if (after) found.push(step.id)
          after = true
          break
        case 'condition': {
          const ways = [pass(step.yes, after), pass(step.no, after)]
          if (ways.every((way) => way === null)) return null
          after = ways.includes(true)
          break
        }
        case 'end':
          return null
      }
    }
    return after
  }
  pass(steps, false)
  return found
}

export function checkFlow(
  draft: FlowDraft,
  channels: ReadonlyMap<string, ChannelRow>,
): CheckedFlow {
  const problems: FlowProblem[] = []
  const warnings: FlowWarning[] = []
  const messages: CheckedMessage[] = []
  const passedBefore = messagesBefore(draft.steps)
  const add = (step_id: string | null, field: string, message: string) => {
    problems.push({ step_id, field, message })
  }

  function conditions<T>(
    stepId: string | null,
    field: string,
    list: DraftCondition[],
    check: (raw: DraftCondition, index: number) => T | string[],
  ): T[] {
    if (list.length > limits.conditionsPerRule) {
      add(
        stepId,
        field,
        `Use at most ${limits.conditionsPerRule} conditions here.`,
      )
    }
    return list.flatMap((raw, index) => {
      const checked = check(raw, index)
      if (!Array.isArray(checked)) return [checked]
      for (const message of checked) add(stepId, `${field}.${index}`, message)
      return []
    })
  }

  /** An entry of the condition `stepId` about a message the person has passed. */
  function checkMessageCondition(
    stepId: string,
    { message = '', op }: DraftCondition,
    index: number,
  ): MessageCondition | string[] {
    const found: string[] = []
    const say = (text: string) => found.push(`Condition ${index + 1}: ${text}`)
    const known = messageOps.find((one) => one === op)
    if (!known) say(`choose one of ${messageOps.join(', ')}.`)
    const before = passedBefore.get(stepId)
    const asked = stepsInOrder(draft.steps).find((one) => one.id === message)
    const name = messageName(draft.steps, message)
    if (message === '') say('Choose the message to look at.')
    else if (asked?.type !== 'message') {
      say('The message it looks at is no longer in the flow. Choose another.')
    } else if (!before?.passed.has(message)) {
      say(
        `Not everyone who comes here has passed ${name}. Choose one that comes earlier on every way to this step.`,
      )
    } else {
      const channel = channels.get(asked.channel_id ?? '')
      const adapter = channel && getChannel(channel.kind)
      if (known && !known.endsWith('sent') && adapter) {
        const { callback } = adapter
        if (!callback) {
          say(
            `${adapter.label} does not report whether a message was delivered or read. Ask whether it was sent.`,
          )
        } else if (known.endsWith('read') && !callback.reportsRead) {
          say(
            `${adapter.label} does not report whether a message was read. Ask whether it was delivered or sent.`,
          )
        } else if (!callback.usesToken && channel.lastCallbackAt === null) {
          // Its reports are off until a secret of the provider is saved.
          say(
            `${adapter.label} has not reported a delivery on ${channel.name} yet. Set up Delivery updates on the channel, or ask whether it was sent.`,
          )
        }
      }
      if (before.justNow.has(message)) {
        warnings.push({
          step_id: stepId,
          message: `There is no wait between ${name} and this condition, so Catalyst may not know yet what became of it. One that has not gone out by then counts as not sent, and is stopped when the person goes the way for that. Add a wait before the condition.`,
        })
      }
    }
    return known && found.length === 0 ? { message, op: known } : found
  }

  function checkMessage(step: DraftStep & { type: 'message' }) {
    const ladder = step.retry_hours && retryHoursProblem(step.retry_hours)
    if (ladder) add(step.id, 'retry_hours', ladder)
    const hours = step.send_hours && sendHoursProblem(step.send_hours)
    if (hours) add(step.id, 'send_hours', hours)
    const channel = channels.get(step.channel_id ?? '')
    const adapter = channel && getChannel(channel.kind)
    if (!channel || !adapter) {
      add(
        step.id,
        'channel_id',
        step.channel_id === null
          ? 'Choose a channel.'
          : channel
            ? "This channel's kind is no longer available. Choose another channel."
            : 'This channel was removed or never existed. Choose another one.',
      )
      return {}
    }
    const message: Record<string, unknown> = {}
    const transactional = step.transactional === true
    const before = problems.length
    // A field at a time, so each can have its own problem.
    for (const field of adapter.messageFields) {
      const problem =
        refusalOf(() =>
          Object.assign(
            message,
            checkFields('message', [field], step.message, null),
          ),
        ) ??
        messageTemplateProblem([field], message)?.message ??
        (transactional
          ? unsubscribeLinkProblem([field], message)?.message
          : undefined)
      if (problem) add(step.id, `message.${field.key}`, problem)
    }
    if (problems.length === before) {
      messages.push({
        stepId: step.id,
        channel,
        adapter,
        message,
        transactional,
      })
    }
    return message
  }

  /** `waited` is the longest a person can have waited on the way here; `ended`: every way here has ended before. */
  type Way = { waited: number; ended: boolean }

  function checkWait(step: DraftStep & { type: 'wait' }, way: Way): number {
    const { seconds } = step
    const maxDays = limits.pathWaitSeconds / dayS
    if (seconds === null) {
      add(step.id, 'seconds', 'Enter how long to wait.')
      return 0
    }
    if (!Number.isInteger(seconds) || seconds < 1) {
      add(
        step.id,
        'seconds',
        'Send the wait as a whole number of seconds, 1 or more.',
      )
      return 0
    }
    if (seconds > limits.pathWaitSeconds) {
      add(step.id, 'seconds', `A wait is at most ${maxDays} days.`)
      return 0
    }
    if (!way.ended) {
      way.waited += seconds
      if (way.waited > limits.pathWaitSeconds) {
        add(
          step.id,
          'seconds',
          `The waits on the way to here add up to more than ${maxDays} days with this one. Shorten one of them.`,
        )
      }
    }
    return seconds
  }

  function checkSteps(steps: DraftStep[], way: Way, level: number): FlowStep[] {
    return steps.map((step) => checkStep(step, way, level))
  }

  /** Moves `way` on past the step. */
  function checkStep(step: DraftStep, way: Way, level: number): FlowStep {
    switch (step.type) {
      case 'wait':
        return { ...step, seconds: checkWait(step, way) }
      case 'message':
        return {
          ...step,
          channel_id: step.channel_id ?? '',
          message: checkMessage(step),
        }
      case 'condition': {
        // Once, on the first that is too deep, not on every one inside it.
        if (level === limits.conditionLevelsPerFlow + 1) {
          add(
            step.id,
            'steps',
            `Conditions go at most ${limits.conditionLevelsPerFlow} levels deep. Move this one out of the others.`,
          )
        }
        if (step.all.length === 0) {
          add(step.id, 'all', 'Add something to check.')
        }
        const all = conditions<StepCondition>(
          step.id,
          'all',
          step.all,
          (raw, index) => {
            if (raw.event !== undefined) return checkEventCondition(raw, index)
            if (raw.message !== undefined) {
              return checkMessageCondition(step.id, raw, index)
            }
            return raw.medium === undefined
              ? checkValueCondition(raw, index)
              : checkReachCondition(raw, index)
          },
        )
        const yesWay = { ...way }
        const noWay = { ...way }
        const yes = checkSteps(step.yes, yesWay, level + 1)
        const no = checkSteps(step.no, noWay, level + 1)
        const open = [yesWay, noWay].filter((one) => !one.ended)
        way.ended = open.length === 0
        way.waited = Math.max(0, ...open.map((one) => one.waited))
        return { ...step, all, yes, no }
      }
      case 'end':
        way.ended = true
        return step
    }
  }

  const { trigger, entry, exit_events, key, no_reentry_seconds, not_counted } =
    draft
  const { holdout_percent, goal } = draft
  const triggerProblem = eventNameProblem(
    trigger.event,
    'Choose the event that starts the flow.',
  )
  if (triggerProblem) add(null, 'trigger.event', triggerProblem)
  const triggerConditions = conditions(
    null,
    'trigger.conditions',
    trigger.conditions,
    checkValueCondition,
  )

  if (draft.steps.length === 0) add(null, 'steps', 'Add a step.')
  const inOrder = [...allSteps(draft.steps)]
  const tooMany = inOrder[limits.stepsPerFlow]
  if (tooMany) {
    add(
      tooMany.id,
      'steps',
      `A flow takes at most ${limits.stepsPerFlow} steps, and this one has ${inOrder.length}. Remove ${inOrder.length - limits.stepsPerFlow}.`,
    )
  }
  const steps = checkSteps(draft.steps, { waited: 0, ended: false }, 1)

  if (exit_events.length > limits.exitEventsPerFlow) {
    add(
      null,
      'exit_events',
      `A flow takes at most ${limits.exitEventsPerFlow} exit events.`,
    )
  }
  exit_events.forEach((name, index) => {
    const problem =
      eventNameProblem(name, 'Choose the event, or remove this one.') ??
      (exit_events.indexOf(name) < index ? `${name} is listed twice.` : null)
    if (problem) add(null, `exit_events.${index}`, problem)
  })

  const wrongKey = key === undefined ? null : keyProblem(key)
  if (wrongKey) add(null, 'key', wrongKey)

  const { min, max } = limits.noReentrySeconds
  if (
    no_reentry_seconds !== undefined &&
    !(
      Number.isInteger(no_reentry_seconds) &&
      no_reentry_seconds >= min &&
      no_reentry_seconds <= max
    )
  ) {
    add(
      null,
      'no_reentry_seconds',
      `The time before someone can enter again is ${min / 60} minute to ${max / dayS} days. Leave it empty to let them in at once.`,
    )
  }

  if (holdout_percent !== undefined) {
    const { min, max } = limits.holdoutPercent
    if (
      !Number.isInteger(holdout_percent) ||
      holdout_percent < min ||
      holdout_percent > max
    ) {
      add(
        null,
        'holdout_percent',
        `Hold out a whole number from ${min} to ${max} percent. Leave it empty to hold out nobody.`,
      )
    }
    if (inOrder.some((step) => step.type === 'message' && step.transactional)) {
      add(
        null,
        'holdout_percent',
        'A flow with a transactional message cannot hold people out: they need that message. Take out the holdout, or the mark on the message.',
      )
    }
  }
  if (goal) {
    const { min, max } = limits.goalDays
    const problem = eventNameProblem(
      goal.event,
      'Choose the event that is the goal, or take the goal out.',
    )
    if (problem) add(null, 'goal.event', problem)
    if (
      goal.days === null ||
      !Number.isInteger(goal.days) ||
      goal.days < min ||
      goal.days > max
    ) {
      add(
        null,
        'goal.days',
        `Give people a whole number from ${min} to ${max} days to do the goal.`,
      )
    }
  }

  return {
    problems,
    warnings: [
      ...unorderedMessages(draft.steps).map((step_id) => ({
        step_id,
        message:
          'There is no wait between this message and the one before it, so they may arrive in either order. Add a wait between them if the order matters.',
      })),
      ...warnings,
    ],
    flow:
      problems.length > 0
        ? null
        : {
            trigger: { event: trigger.event, conditions: triggerConditions },
            entry,
            exit_events,
            ...(key === undefined ? {} : { key }),
            ...(no_reentry_seconds === undefined ? {} : { no_reentry_seconds }),
            ...(not_counted ? { not_counted } : {}),
            ...(holdout_percent === undefined ? {} : { holdout_percent }),
            // Checked above, so the days are there.
            ...(goal ? { goal: goal as Goal } : {}),
            steps,
          },
    messages,
  }
}
