import { hoursFor } from '../person-hours'
import type { MatchInput } from '../pipeline/match'
import { conditionHolds } from '../pipeline/match'
import { opensAt } from '../send-hours'
import type {
  DraftStep,
  Flow,
  FlowStep,
  MessageOp,
  StepCondition,
} from './definition'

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

/** Every entry of the conditions among these steps. */
function entriesOf(steps: FlowStep[]): StepCondition[] {
  return steps.flatMap((step) =>
    step.type === 'condition'
      ? [...step.all, ...entriesOf(step.yes), ...entriesOf(step.no)]
      : [],
  )
}

/** What the conditions among these steps ask for, besides values, each once. */
export function askedIn(steps: FlowStep[]): {
  /** Names of events. */
  events: string[]
  /** Ids of message steps. */
  messages: string[]
  mediums: string[]
} {
  const all = entriesOf(steps)
  const each = (list: string[]) => [...new Set(list)]
  return {
    events: each(all.flatMap((one) => ('event' in one ? [one.event] : []))),
    messages: each(
      all.flatMap((one) => ('message' in one ? [one.message] : [])),
    ),
    mediums: each(all.flatMap((one) => ('medium' in one ? [one.medium] : []))),
  }
}

/**
 * How far a message has got. `sent` also when it may have been: it is being
 * sent, or a try ended without an answer. Then nothing is sent in its place.
 */
export type MessageState = 'not_sent' | 'sent' | 'delivered' | 'read'

const stateOrder: MessageState[] = ['not_sent', 'sent', 'delivered', 'read']

export function messageHolds(op: MessageOp, state: MessageState): boolean {
  const no = op.startsWith('not_')
  const asked = (no ? op.slice(4) : op) as MessageState
  const got = stateOrder.indexOf(state) >= stateOrder.indexOf(asked)
  return got !== no
}

/** Whether a person can be sent a message on a medium, and if not, why. */
export type ReachState = 'reachable' | 'no_address' | 'bounced' | 'unsubscribed'

/**
 * For each condition, the messages a person has passed on every way there, and
 * those of them that came with no wait in between on some way.
 */
export function messagesBefore(
  steps: DraftStep[],
): Map<string, { passed: ReadonlySet<string>; justNow: ReadonlySet<string> }> {
  type Way = { passed: Set<string>; justNow: Set<string>; ended: boolean }
  const found = new Map<
    string,
    { passed: ReadonlySet<string>; justNow: ReadonlySet<string> }
  >()
  const pass = (list: DraftStep[], start: Way): Way => {
    let way = start
    for (const step of list) {
      switch (step.type) {
        case 'wait':
          way = { ...way, justNow: new Set() }
          break
        case 'message':
          way = {
            ...way,
            passed: new Set([...way.passed, step.id]),
            justNow: new Set([...way.justNow, step.id]),
          }
          break
        case 'condition': {
          found.set(step.id, { passed: way.passed, justNow: way.justNow })
          const yes = pass(step.yes, way)
          const no = pass(step.no, way)
          if (yes.ended || no.ended) {
            // Nobody comes out of a side that ends. Behind two of them nobody gets.
            const out = yes.ended ? no : yes
            way = { ...out, ended: way.ended || (yes.ended && no.ended) }
          } else {
            way = {
              passed: new Set(
                [...yes.passed].filter((id) => no.passed.has(id)),
              ),
              justNow: new Set([...yes.justNow, ...no.justNow]),
              ended: way.ended,
            }
          }
          break
        }
        case 'end':
          way = { ...way, ended: true }
          break
      }
    }
    return way
  }
  pass(steps, { passed: new Set(), justNow: new Set(), ended: false })
  return found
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
  passed: {
    step_id: string
    result: 'done' | 'yes' | 'no'
    /** What a condition found, one for each entry: `null` for a value or an event. Left out when all are. */
    found?: (MessageState | ReachState | null)[]
  }[]
  messages: MessageStep[]
  /**
   * The messages a condition found not sent, where the person went the way for
   * that. One that still waits must not go out any more.
   */
  replaced: string[]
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
    messages = new Map(),
    reach = new Map(),
  }: {
    from: number
    now: number
    input: MatchInput
    /** The events the person did since entering, of those asked for. */
    happened: ReadonlySet<string>
    /** Of the messages asked for, by step id. One that is not here has not gone out. */
    messages?: ReadonlyMap<string, MessageState>
    /** Of the mediums asked for: for a marketing and for a transactional message. */
    reach?: ReadonlyMap<
      string,
      { marketing: ReachState; transactional: ReachState }
    >
  },
): Walked {
  type Checked = { holds: boolean; found: MessageState | ReachState | null }
  const check = (condition: StepCondition): Checked => {
    if ('event' in condition) {
      const did = happened.has(condition.event)
      return { holds: did === (condition.op === 'happened'), found: null }
    }
    if ('message' in condition) {
      const found = messages.get(condition.message) ?? 'not_sent'
      return { holds: messageHolds(condition.op, found), found }
    }
    if ('medium' in condition) {
      const kind = condition.transactional ? 'transactional' : 'marketing'
      const found = reach.get(condition.medium)?.[kind] ?? 'no_address'
      return { holds: found === 'reachable', found }
    }
    return { holds: conditionHolds(condition, input), found: null }
  }

  const walked: Walked = {
    passed: [],
    messages: [],
    replaced: [],
    waiting: null,
  }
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
        reached = step.send_hours
          ? opensAt(hoursFor(step.send_hours, input.traits), now)
          : now
        pass(step, 'done')
        break
      case 'condition': {
        const checks = step.all.map(check)
        const took = checks.every(({ holds }) => holds) ? 'yes' : 'no'
        left = [...step[took], ...rest]
        const found = checks.map((one) => one.found)
        walked.passed.push({
          step_id: step.id,
          result: took,
          ...(found.some((one) => one !== null) ? { found } : {}),
        })
        step.all.forEach((one, index) => {
          // "Yes" is the way for "was not sent", "No" the one for "was sent".
          const itsWay = checks[index]?.holds ? 'yes' : 'no'
          if (
            'message' in one &&
            found[index] === 'not_sent' &&
            took === itsWay
          ) {
            walked.replaced.push(one.message)
          }
        })
        break
      }
      case 'end':
        pass(step, 'done')
        return walked
    }
  }
  return walked
}
