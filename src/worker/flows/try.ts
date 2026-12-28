import { type ChannelAdapter, getChannel } from '../channels'
import type { Bindings } from '../env'
import {
  assumedSentence,
  conditionSentence,
  enteredRecentlySentence,
  eventConditionSentence,
  exitEventSentence,
  type Fix,
  heldOutSentence,
  keyMissingSentence,
  messageFoundSentence,
  reachFoundSentence,
  tooOldForFlowSentence,
} from '../explain'
import { isoTime } from '../http'
import { currentUserId, idsOfPerson } from '../merges'
import { type CapStanding, readCap } from '../message-cap'
import { hoursFor } from '../person-hours'
import { eventsSince } from '../pipeline/flow-runs'
import { type Condition, type MatchInput, tooOld } from '../pipeline/match'
import type { PreviewField } from '../pipeline/message'
import { ruleOutcome, shownOutcome } from '../pipeline/outcomes'
import { reachOn } from '../reach'
import {
  fillMessage,
  messageStops,
  parseObject,
  type Stop,
  sendsTo,
  type TriedEvent,
} from '../rule-check'
import { opensAt, type SendHours } from '../send-hours'
import { type Sensitive, sensitiveOf } from '../sensitive'
import type { ChannelRow } from '../services/channels'
import type { DraftStep, Flow, FlowStep, StepCondition } from './definition'
import { isHeldOut } from './holdout'
import { keyValueSql, startValueSql } from './key'
import { type MessageState, messageHolds } from './walk'
import { messageName } from './words'

/**
 * Test: the way one stored event would take its person through a flow, if
 * every wait were over now. It sends nothing and makes no delivery and no run.
 */

export type FlowStop = {
  code: Stop['code'] | 'entered_recently' | 'held_out' | 'exit_event_happened'
  sentence: string
  fix: Fix | null
}

/** One condition: whether it holds, and when it does not, why. */
type Checked = { holds: boolean; sentence: string | null }

export type PathStep =
  | { step_id: string; type: 'wait'; seconds: number }
  | {
      step_id: string
      type: 'message'
      channel: { id: string; name: string; kind: string }
      fields: PreviewField[]
      /** What would skip this message. The person goes on to the next step all the same. */
      stops: FlowStop[]
      /** In the time zone of this person. `null`: it may go out at any hour. */
      send_hours: SendHours | null
      /** When its hours open, for a message that would wait for them now. */
      held_until: string | null
      /** The cap it counts for and what counts for this person now, `null` when there is none. */
      cap: CapStanding | null
      transactional: boolean
      /** That it goes out although the person unsubscribed from marketing; else `null`. */
      note: string | null
    }
  | {
      step_id: string
      type: 'condition'
      took: 'yes' | 'no'
      checks: Checked[]
      /** What Test takes the messages for that it asks about, `null` when it asks for none. */
      note: string | null
    }
  | { step_id: string; type: 'end' }

/** `null` when it holds, else why not. */
function failedValue(
  condition: Condition,
  input: MatchInput,
  sensitive: Sensitive,
): string | null {
  const outcome = ruleOutcome('', [condition], input)
  return outcome.result === 'condition_failed'
    ? conditionSentence(shownOutcome(outcome, sensitive))
    : null
}

/** A stop as a flow says it: the places a fix links to are a rule's, except the person. */
function forFlow({ fix, ...stop }: Stop): FlowStop {
  return {
    ...stop,
    fix: fix && {
      ...fix,
      link:
        fix.link?.place === 'person' || fix.link?.place === 'settings'
          ? fix.link
          : null,
    },
  }
}

export async function tryFlow(
  env: Bindings,
  productId: string,
  flowId: string,
  flow: Flow,
  /** The channels the flow was checked with. */
  channels: ReadonlyMap<string, ChannelRow>,
  event: TriedEvent,
  now: number,
): Promise<{
  /** As they are. Whoever shows them asks `sensitive`; the path and the stops are ready to show. */
  traits: Record<string, unknown>
  sensitive: Sensitive
  stops: FlowStop[]
  path: PathStep[]
}> {
  const userId = await currentUserId(env, productId, event.userId)
  const profile = await env.DB.prepare(
    `SELECT p.sensitive_keys, u.traits FROM products p
     LEFT JOIN profiles u ON u.product_id = p.id AND u.user_id = ?2
     WHERE p.id = ?1`,
  )
    .bind(productId, userId)
    .first<{ sensitive_keys: string | null; traits: string | null }>()
  const sensitive = sensitiveOf(profile?.sensitive_keys)
  const input: MatchInput = {
    properties: parseObject(event.properties),
    traits: parseObject(profile?.traits),
  }
  const who = { productId, userId }
  const same = { key: flow.key, eventId: event.eventId }
  const happened = async (name: string) => {
    const { occurredAt } = event
    const did = await eventsSince(
      env,
      productId,
      userId,
      [name],
      occurredAt,
      same,
    )
    return did.has(name)
  }

  const stops: FlowStop[] = []
  if (tooOld(event.occurredAt, event.receivedAt)) {
    stops.push({ code: 'too_old', sentence: tooOldForFlowSentence, fix: null })
  }
  for (const condition of flow.trigger.conditions) {
    const sentence = failedValue(condition, input, sensitive)
    if (sentence === null) continue
    stops.push({
      code: 'condition_failed',
      sentence,
      fix: {
        text: 'The flow asks for this. Change its trigger if this event should start it.',
        link: null,
      },
    })
  }
  // The run needs a value of its own.
  const value =
    flow.key === undefined
      ? null
      : await env.DB.prepare(
          `SELECT ${keyValueSql('e.properties', '?3')} AS value FROM events e
           WHERE e.product_id = ?1 AND e.event_id = ?2`,
        )
          .bind(productId, event.eventId, flow.key)
          .first<string | null>('value')
  if (flow.key !== undefined && value === null) {
    stops.push({
      code: 'condition_failed',
      sentence: keyMissingSentence(flow.key),
      fix: {
        text: 'Send the property with this event, or leave the key out of the flow.',
        link: null,
      },
    })
  }
  if (flow.no_reentry_seconds !== undefined) {
    // Not the run this event started itself: Test asks about the event as if it came in now.
    const entered = await env.DB.prepare(
      `SELECT 1 FROM flow_runs r
       WHERE product_id = ?1 AND user_id IN ${idsOfPerson('?1', '?2')} AND flow_id = ?3 AND event_id <> ?4
         AND created_at > ?5
         AND (?6 IS NULL OR ${startValueSql('r', '?6')} = ?7) LIMIT 1`,
    )
      .bind(
        productId,
        userId,
        flowId,
        event.eventId,
        now - flow.no_reentry_seconds * 1000,
        flow.key ?? null,
        value,
      )
      .first()
    if (entered) {
      stops.push({
        code: 'entered_recently',
        sentence: enteredRecentlySentence,
        fix: {
          text: 'The flow asks for this. Shorten the time before someone can enter again if this event should start it.',
          link: null,
        },
      })
    }
  }
  if (await isHeldOut(flowId, userId, flow.holdout_percent)) {
    stops.push({
      code: 'held_out',
      sentence: heldOutSentence,
      fix: {
        text: 'The flow asks for this. Test with an event of another person, or take the holdout out of the flow.',
        link: null,
      },
    })
  }
  for (const name of flow.exit_events) {
    if (!(await happened(name))) continue
    stops.push({
      code: 'exit_event_happened',
      sentence: exitEventSentence(name),
      fix: null,
    })
  }

  /** The messages on the path so far: whether they would send. */
  const sends = new Map<string, boolean>()
  const nameOf = (stepId: string) =>
    messageName(flow.steps as DraftStep[], stepId)

  async function check(condition: StepCondition): Promise<Checked> {
    if ('message' in condition) {
      const { message: asked, op } = condition
      const state: MessageState = sends.get(asked) ? 'delivered' : 'not_sent'
      return messageHolds(op, state)
        ? { holds: true, sentence: null }
        : {
            holds: false,
            sentence: messageFoundSentence(nameOf(asked), state),
          }
    }
    if ('medium' in condition) {
      const { medium, transactional } = condition
      const found = await reachOn(env, who, input.traits, medium)
      const state = transactional ? found.transactional : found.marketing
      return state === 'reachable'
        ? { holds: true, sentence: null }
        : { holds: false, sentence: reachFoundSentence(medium, state) }
    }
    const sentence = !('event' in condition)
      ? failedValue(condition, input, sensitive)
      : (await happened(condition.event)) === (condition.op === 'happened')
        ? null
        : eventConditionSentence(condition)
    return { holds: sentence === null, sentence }
  }

  async function message(
    step: FlowStep & { type: 'message' },
  ): Promise<PathStep> {
    const channel = channels.get(step.channel_id) as ChannelRow
    const adapter = getChannel(channel.kind) as ChannelAdapter
    const filled = await fillMessage(
      env,
      productId,
      adapter,
      step.message,
      event,
    )
    const { id, name, kind } = channel
    const transactional = step.transactional === true
    const cap =
      flow.not_counted || transactional
        ? null
        : await readCap(
            env,
            productId,
            adapter,
            { userId, to: sendsTo(adapter, filled.traits) },
            now,
          )
    const hours = step.send_hours
      ? hoursFor(step.send_hours, input.traits)
      : null
    const opens = hours ? opensAt(hours, now) : now
    const { stops, note } = await messageStops(
      env,
      productId,
      adapter,
      userId,
      filled,
      cap,
      transactional,
    )
    return {
      step_id: step.id,
      type: 'message',
      channel: { id, name, kind },
      fields: filled.fields,
      stops: stops.map(forFlow),
      send_hours: hours,
      held_until: opens > now ? isoTime(opens) : null,
      cap,
      transactional,
      note,
    }
  }

  const path: PathStep[] = []

  /** Walks one list; `false` once the person has left at an `end`. */
  async function walk(steps: FlowStep[]): Promise<boolean> {
    for (const step of steps) {
      switch (step.type) {
        case 'wait':
          path.push({ step_id: step.id, type: 'wait', seconds: step.seconds })
          break
        case 'message': {
          const at = await message(step)
          sends.set(step.id, at.type === 'message' && at.stops.length === 0)
          path.push(at)
          break
        }
        case 'condition': {
          const checks = await Promise.all(step.all.map(check))
          const took = checks.every(({ holds }) => holds) ? 'yes' : 'no'
          const asked = step.all.flatMap((one) =>
            'message' in one ? [one.message] : [],
          )
          const notes = [...new Set(asked)].map((id) =>
            assumedSentence(nameOf(id), sends.get(id) === true),
          )
          path.push({
            step_id: step.id,
            type: 'condition',
            took,
            checks,
            note: notes.join(' ') || null,
          })
          if (!(await walk(step[took]))) return false
          break
        }
        case 'end':
          path.push({ step_id: step.id, type: 'end' })
          return false
      }
    }
    return true
  }
  await walk(flow.steps)
  return { traits: input.traits, sensitive, stops, path }
}
