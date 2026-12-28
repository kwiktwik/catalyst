import type { MatchInput } from '../pipeline/match'
import { conditionHolds } from '../pipeline/match'
import { opensAt } from '../send-hours'
import type { DraftStep, Flow, FlowStep, StepCondition } from './definition'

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

/** The most messages one person passes on any one way through. */
export function mostMessages(steps: DraftStep[]): number {
  let most = 0
  /** How many were passed on the way out, `null` when every way ends inside. */
  const pass = (list: DraftStep[], before: number): number | null => {
    let passed = before
    for (const step of list) {
      if (step.type === 'end') return null
      if (step.type === 'message') {
        passed += 1
        most = Math.max(most, passed)
      } else if (step.type === 'condition') {
        const ways = [pass(step.yes, passed), pass(step.no, passed)].filter(
          (way) => way !== null,
        )
        if (ways.length === 0) return null
        passed = Math.max(...ways)
      }
    }
    return passed
  }
  pass(steps, 0)
  return most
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

/** Whether a transactional message may go out before the next wait. */
export function transactionalNext(steps: FlowStep[]): boolean {
  for (const step of steps) {
    if (step.type === 'wait' || step.type === 'end') return false
    if (step.type === 'message' && step.transactional) return true
    if (
      step.type === 'condition' &&
      (transactionalNext(step.yes) || transactionalNext(step.no))
    ) {
      return true
    }
  }
  return false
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
 * from `now`, or from when its allowed hours open, so a late message is not
 * followed too soon by the next, nor overtaken by it.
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
        reached = step.send_hours ? opensAt(step.send_hours, now) : now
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
