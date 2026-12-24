import type { MatchInput } from '../pipeline/match'
import { conditionHolds } from '../pipeline/match'
import type { Flow, FlowStep, StepCondition } from './definition'

/** Moving through the steps of a flow that has no gaps. Nothing here reads or writes. */

type MessageStep = FlowStep & { type: 'message' }

/** Every step still to come after the step `id`, or `null` when there is no such step. */
export function stepsAfter(steps: FlowStep[], id: string): FlowStep[] | null {
  for (const [index, step] of steps.entries()) {
    const rest = steps.slice(index + 1)
    if (step.id === id) return rest
    if (step.type !== 'condition') continue
    // Both sides go on with the outer list.
    const inside = stepsAfter(step.yes, id) ?? stepsAfter(step.no, id)
    if (inside) return [...inside, ...rest]
  }
  return null
}

export function findStep(steps: FlowStep[], id: string): FlowStep | null {
  for (const step of steps) {
    if (step.id === id) return step
    if (step.type !== 'condition') continue
    const inside = findStep(step.yes, id) ?? findStep(step.no, id)
    if (inside) return inside
  }
  return null
}

export function findMessage(steps: FlowStep[], id: string): MessageStep | null {
  const step = findStep(steps, id)
  return step?.type === 'message' ? step : null
}

/** The names the conditions among these steps ask for with `happened` or `not_happened`. */
export function askedEvents(steps: FlowStep[]): string[] {
  return steps.flatMap((step) =>
    step.type === 'condition'
      ? [
          ...step.all.flatMap((one) => ('event' in one ? [one.event] : [])),
          ...askedEvents(step.yes),
          ...askedEvents(step.no),
        ]
      : [],
  )
}

export type Walked = {
  /** The steps passed, in order, each with its result. */
  passed: { step_id: string; result: 'done' | 'yes' | 'no' }[]
  messages: MessageStep[]
  /** The wait the person is in now. `null`: the flow is over for them. */
  waiting: { step_id: string; due_at: number } | null
}

/**
 * Goes through `steps` up to the first wait that is not over at `now`.
 *
 * `from` is when the first step was reached. A wait counts from the end of the
 * step before it, so waits in a row add up exactly; after a message it counts
 * from `now`, so a late message is not followed too soon by the next.
 */
export function walk(
  steps: FlowStep[],
  {
    from,
    now,
    input,
    happened,
  }: {
    from: number
    now: number
    input: MatchInput
    /** The events the person did since entering, of those asked for. */
    happened: ReadonlySet<string>
  },
): Walked {
  const holds = (condition: StepCondition) =>
    'event' in condition
      ? happened.has(condition.event) === (condition.op === 'happened')
      : conditionHolds(condition, input)

  const walked: Walked = { passed: [], messages: [], waiting: null }
  const pass = (step: FlowStep, result: 'done' | 'yes' | 'no') =>
    walked.passed.push({ step_id: step.id, result })
  let reached = from
  let left: Flow['steps'] = steps
  while (left.length > 0) {
    const [step, ...rest] = left as [FlowStep, ...FlowStep[]]
    left = rest
    switch (step.type) {
      case 'wait': {
        const dueAt = reached + step.seconds * 1000
        if (dueAt > now) {
          walked.waiting = { step_id: step.id, due_at: dueAt }
          return walked
        }
        reached = dueAt
        pass(step, 'done')
        break
      }
      case 'message':
        walked.messages.push(step)
        reached = now
        pass(step, 'done')
        break
      case 'condition': {
        const took = step.all.every(holds) ? 'yes' : 'no'
        left = [...step[took], ...rest]
        pass(step, took)
        break
      }
      case 'end':
        pass(step, 'done')
        return walked
    }
  }
  return walked
}
