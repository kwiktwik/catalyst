import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { isSame } from '../../worker/flows/same'
import {
  conditionText,
  conditionTextIn,
  durationLabel,
} from '../../worker/flows/words'
import { retryHoursWords } from '../../worker/retry-hours'
import { type SendHours, sendHoursWords } from '../../worker/send-hours'
import { type Difference, kindWords, labelOf, valueText } from '../differences'
import {
  capWords,
  entryLabels,
  goalWords,
  holdoutWords,
  keyWords,
  reentryWords,
  type StepChannel,
  type StepKind,
  stepWords,
} from './step-words'
import { allSteps } from './tree'

/**
 * What a publish changes for the people who come in from then on
 * (docs/MCP.md, "Approvals"). Every part of a definition is compared as it is
 * stored, not as it reads: when two are not the same, a row says so.
 */

/** The ids of the steps in both, nested as they are: when it differs, a step was moved. */
function shapeOf(steps: DraftStep[], both: ReadonlySet<string>): unknown[] {
  return steps.flatMap((step) => {
    const inside =
      step.type === 'condition'
        ? [shapeOf(step.yes, both), shapeOf(step.no, both)]
        : []
    // A step that is gone or new has its own row; what was inside it did move.
    return both.has(step.id) || inside.some((side) => side.length > 0)
      ? [[both.has(step.id) ? step.id : null, ...inside]]
      : []
  })
}

const retryWords = (hours: number[] | undefined) =>
  hours ? `Again ${retryHoursWords(hours)}` : 'Not again'

const hoursWords = (hours: SendHours | undefined) =>
  hours ? sendHoursWords(hours) : 'Any hour'

export function flowDifferences(
  live: FlowDraft,
  next: FlowDraft,
  channels: StepChannel[],
  kinds: StepKind[],
): Difference[] {
  const rows: Difference[] = []
  const compare = <T>(
    label: string,
    a: T,
    b: T,
    /** `steps` are all steps of the version the value is from. */
    words: (value: T, steps: DraftStep[]) => string,
  ) => {
    if (isSame(a, b)) return
    rows.push({
      label,
      before: words(a, live.steps),
      after: words(b, next.steps),
    })
  }
  const name = (event: string) => event || 'Not chosen'

  compare('Starts on', live.trigger.event, next.trigger.event, name)
  compare(
    'Only when',
    live.trigger.conditions,
    next.trigger.conditions,
    (list) => list.map((one) => conditionText(one)).join('\n') || 'Every time',
  )
  compare(
    'One person starts it',
    live.entry,
    next.entry,
    (entry) => entryLabels[entry],
  )
  compare(
    'Ends early on',
    live.exit_events,
    next.exit_events,
    (list) => list.map(name).join('\n') || 'Nothing',
  )

  compare('One run per', live.key, next.key, keyWords)
  compare(
    'Can enter again',
    live.no_reentry_seconds,
    next.no_reentry_seconds,
    reentryWords,
  )
  compare('Message cap', live.not_counted, next.not_counted, capWords)
  compare('Hold out', live.holdout_percent, next.holdout_percent, holdoutWords)
  compare('Goal', live.goal, next.goal, goalWords)

  const before = allSteps(live.steps)
  const after = allSteps(next.steps)
  const kindOf = (channelId: string | null) => {
    const channel = channels.find((one) => one.id === channelId)
    return kinds.find((one) => one.kind === channel?.kind)
  }
  /** The step whole, as a new or removed one is shown. */
  const whole = (step: DraftStep, all: DraftStep[]) => {
    const { title } = stepWords(step, channels, kinds, all)
    if (step.type !== 'message') return title
    const fields = kindOf(step.channel_id)?.messageFields
    return [
      title,
      ...Object.entries(step.message).map(
        ([key, value]) => `${labelOf(fields, key)}: ${valueText(value)}`,
      ),
      ...(step.retry_hours
        ? [`If the provider says "not now": ${retryWords(step.retry_hours)}`]
        : []),
      ...(step.send_hours
        ? [`Allowed hours: ${hoursWords(step.send_hours)}`]
        : []),
      ...(step.transactional ? [`Kind of message: ${kindWords(true)}`] : []),
    ].join('\n')
  }
  const old = new Map(before.map((step) => [step.id, step]))
  /** Steps that stay what they are: the same id and the same type. */
  const kept = new Set<string>()

  after.forEach((step, index) => {
    const label = `Step ${index + 1}`
    const was = old.get(step.id)
    if (was?.type !== step.type) {
      rows.push({
        label: `${label}, new`,
        before: 'Not there',
        after: whole(step, next.steps),
      })
      return
    }
    kept.add(step.id)
    if (step.type === 'wait' && was.type === 'wait') {
      compare(label, was.seconds, step.seconds, (seconds) =>
        seconds ? `Wait ${durationLabel(seconds)}` : 'Wait',
      )
    }
    if (step.type === 'condition' && was.type === 'condition') {
      compare(`${label}, checks`, was.all, step.all, (all, steps) =>
        all.map(conditionTextIn(steps)).join('\nand '),
      )
    }
    if (step.type === 'message' && was.type === 'message') {
      compare(
        `${label}, channel`,
        was.channel_id,
        step.channel_id,
        (id) => channels.find((one) => one.id === id)?.name ?? 'A removed one',
      )
      const fields = kindOf(step.channel_id)?.messageFields
      for (const key of new Set([
        ...Object.keys(was.message),
        ...Object.keys(step.message),
      ])) {
        compare(
          `${label}, ${labelOf(fields, key)}`,
          was.message[key],
          step.message[key],
          valueText,
        )
      }
      compare(
        `${label}, if the provider says "not now"`,
        was.retry_hours,
        step.retry_hours,
        retryWords,
      )
      compare(
        `${label}, allowed hours`,
        was.send_hours,
        step.send_hours,
        hoursWords,
      )
      compare(
        `${label}, kind of message`,
        was.transactional,
        step.transactional,
        kindWords,
      )
    }
  })
  before.forEach((step, index) => {
    if (kept.has(step.id)) return
    rows.push({
      label: `Step ${index + 1} before, removed`,
      before: whole(step, live.steps),
      after: 'Not there',
    })
  })
  if (!isSame(shapeOf(live.steps, kept), shapeOf(next.steps, kept))) {
    const outline = (
      steps: DraftStep[],
      all: DraftStep[],
      whole: DraftStep[],
      into = '',
    ): string =>
      steps
        .map((step) => {
          const line = `${into}${all.indexOf(step) + 1}. ${stepWords(step, channels, kinds, whole).title}`
          if (step.type !== 'condition') return line
          return [
            line,
            ...(['yes', 'no'] as const).map((side) =>
              step[side].length === 0
                ? ''
                : `${into}   ${side === 'yes' ? 'Yes' : 'No'}:\n${outline(step[side], all, whole, `${into}   `)}`,
            ),
          ]
            .filter(Boolean)
            .join('\n')
        })
        .join('\n')
    rows.push({
      label: 'Order of the steps',
      before: outline(live.steps, before, live.steps),
      after: outline(next.steps, after, next.steps),
    })
  }
  return rows
}
