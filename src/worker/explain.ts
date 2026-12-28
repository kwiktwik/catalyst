import type { MessageState, ReachState } from './flows/walk'
import { durationLabel } from './flows/words'
import { limits } from './limits'
import { hidden } from './mask'
import type { RunEnd } from './pipeline/flow-runs'
import type { Outcome } from './pipeline/outcomes'

const paceWaitHours = limits.pace.waitMs / (60 * 60 * 1000)

/**
 * Why a message did or did not go out, in words: one sentence and one fix per
 * reason, and one line per result of an event. The screens read it, and
 * whatever else explains a message must too, so the words are the same
 * everywhere. A new reason code belongs in `reasons` (test/explain.test.ts).
 */

/** Where a fix is made. The screens turn it into a link. */
export type Place =
  'rule' | 'new_rule' | 'flow' | 'new_flow' | 'channel' | 'person' | 'settings'

/** What a message comes from, as the word for it. */
type Source = 'rule' | 'flow'

export type Fix = {
  text: string
  /** `null` when there is nothing to open. */
  link: { place: Place; label: string } | null
}

/** The builder of a flow, below `/products/<id>/`; with a step, that step open. */
export function flowPlace(flowId: string, stepId?: string | null): string {
  const path = `flows/${encodeURIComponent(flowId)}`
  return stepId ? `${path}?step=${encodeURIComponent(stepId)}` : path
}

/** The address of a place, below `/products/<id>/`. */
export function placePath(
  place: Place,
  ids: {
    /** Of the rule, or of the flow. */
    rule_id: string
    flow_step_id?: string | null
    channel_id: string
    user_id: string
  },
): string {
  switch (place) {
    case 'rule':
      return `rules/${encodeURIComponent(ids.rule_id)}`
    case 'new_rule':
      return 'rules/new'
    case 'flow':
      return flowPlace(ids.rule_id, ids.flow_step_id)
    case 'new_flow':
      return 'flows/new'
    case 'channel':
      return `channels/${encodeURIComponent(ids.channel_id)}/edit`
    case 'person':
      return `people/${encodeURIComponent(ids.user_id)}`
    case 'settings':
      return 'settings'
  }
}

type Explained = {
  /** `detail` is the delivery's `last_error`. */
  sentence: (detail: string | null) => string
  /** A link to `rule` goes to the flow when the message comes from one. */
  fix: (detail: string | null, from: Source) => Fix
}

function at(place: Place, label: string, text: string): Fix {
  return { text, link: { place, label } }
}

/** What a person is asked before messages of this kind go out. */
export const transactionalSentence = (count: number) =>
  count === 1
    ? '1 message is transactional. An unsubscribe from marketing will not stop it.'
    : `${count} messages are transactional. An unsubscribe from marketing will not stop them.`

/** For Test: a transactional message to someone who does not get marketing. */
export const stillSendsSentence = (medium: string) =>
  `Unsubscribed from marketing on ${medium}, would still send: this message is transactional.`

const bouncedFix =
  "Send this person's right address with identify: a new address gets messages. If this one works again, allow it on their page."

/** Every code a delivery's `reason` may hold. */
export const reasons = {
  rule_off: {
    sentence: () =>
      'The rule was turned off or deleted before the message went out.',
    fix: () =>
      at('rule', 'Open rule', 'Turn the rule on if it should send again.'),
  },
  channel_removed: {
    sentence: () => 'The channel was removed before the message went out.',
    fix: (_, from) =>
      at('rule', `Open ${from}`, `Choose another channel in the ${from}.`),
  },
  unless_event_happened: {
    sentence: (event) =>
      `The user did the rule's "unless" event${event ? ` (${event})` : ''} after this one, so nothing was sent.`,
    fix: () =>
      at(
        'rule',
        'Open rule',
        'The rule asks for this. To send anyway, take the "unless" event out of the rule.',
      ),
  },
  no_address: {
    sentence: (trait) =>
      trait
        ? `This user has no ${trait} (the trait "${trait}" is not set).`
        : 'This user has no address for this channel.',
    fix: (trait) =>
      at(
        'person',
        'Open person',
        `Send this person's ${trait ? `"${trait}"` : 'address'} as a trait with identify.`,
      ),
  },
  address_bounced: {
    sentence: (medium) =>
      `An earlier message to this person's address${medium ? ` on ${medium}` : ''} bounced for good, so nothing goes to it.`,
    fix: () => at('person', 'Open person', bouncedFix),
  },
  unsubscribed: {
    sentence: (medium) =>
      medium
        ? `This person unsubscribed from ${medium}.`
        : 'This person unsubscribed from messages of this kind.',
    fix: () =>
      at(
        'person',
        'Open person',
        'Nothing is wrong. Only if the person asks for messages again, change it on their page.',
      ),
  },
  missing_variable: {
    sentence: (path) =>
      path
        ? `The message uses {{ ${path} }}, this ${path.startsWith('event.') ? 'event' : 'user'} has no value for it, and it has no default.`
        : 'The message uses a variable this user has no value for.',
    fix: (path) =>
      at(
        'rule',
        'Edit message',
        path === 'unsubscribe_url'
          ? 'This channel has no unsubscribe link. Take {{ unsubscribe_url }} out of the message.'
          : `Add a default, like {{ ${path ?? 'user.traits.first_name'} | default: "there" }}.`,
      ),
  },
  frequency_cap: {
    sentence: (medium) =>
      `This person already got as many messages${medium ? ` on ${medium}` : ''} as the message cap allows.`,
    fix: () =>
      at(
        'settings',
        'Open Settings',
        'Nothing is wrong. To send more, raise the message cap. A flow can also be marked as not counted.',
      ),
  },
  invalid_address: {
    sentence: () => "The provider says the user's address is not valid.",
    fix: () =>
      at(
        'person',
        'Open person',
        "Correct this person's address with identify. The error says what is wrong with it.",
      ),
  },
  bounced: {
    sentence: (words) =>
      `The message bounced: its address cannot be delivered to.${said(words)}`,
    fix: () => at('person', 'Open person', bouncedFix),
  },
  provider_rejected: {
    sentence: () => 'The provider refused the message.',
    fix: () =>
      at('rule', 'Edit message', 'Change what the error names in the message.'),
  },
  provider_unavailable: {
    sentence: () => 'The provider could not be reached.',
    fix: () =>
      at(
        'channel',
        'Open channel',
        "Check that the provider is up and the channel's settings are right, then send a test.",
      ),
  },
  retries_exhausted: {
    sentence: () => 'Every retry failed, so Catalyst stopped trying.',
    fix: () =>
      at(
        'channel',
        'Open channel',
        'The error is from the last try. Correct the channel, then send a test.',
      ),
  },
  outcome_unknown: {
    sentence: () =>
      'Catalyst could not tell whether the provider got the message, so it did not send it again.',
    fix: () =>
      at(
        'person',
        'Open person',
        "Look the message up in the provider's own log. If it is not there, reach this person another way.",
      ),
  },
  exit_event_happened: {
    sentence: (event) =>
      `The person did an exit event of the flow${event ? ` (${event})` : ''} after entering it, so nothing was sent.`,
    fix: () =>
      at(
        'flow',
        'Open flow',
        'Nothing is wrong. To send anyway, take the exit event out of the flow.',
      ),
  },
  flow_off: {
    sentence: () =>
      'The flow was stopped or deleted before the message went out.',
    fix: () =>
      at(
        'flow',
        'Open flow',
        'Turn the flow on if it should send again. It then starts for new events, not for people who were stopped.',
      ),
  },
  held_too_long: {
    // The detail says what held it. None: flows were switched off.
    sentence: (what) =>
      what === 'pace'
        ? `It waited ${paceWaitHours} hours for the pace of its channel, so it was not sent.`
        : what === 'pause'
          ? 'It was held by a pause and more than 24 hours late when that ended, so it was not sent.'
          : 'Flows were paused, and this message was more than 24 hours late when they went on, so it was not sent.',
    fix: (what) =>
      what === 'pace'
        ? at(
            'channel',
            'Open channel',
            'More messages want to go out than the pace of the channel lets through. Raise the pace if your provider allows it, or send fewer.',
          )
        : at(
            'person',
            'Open person',
            'If the message still matters, reach this person another way.',
          ),
  },
  replaced: {
    sentence: () =>
      'A condition of the flow asked for this message before it had gone out, and the person went the way for that. So it was stopped, and they do not get both.',
    fix: () =>
      at(
        'flow',
        'Open flow',
        'Nothing is wrong. To give the message more time, make the wait before the condition longer.',
      ),
  },
  removed_from_flow: {
    sentence: () =>
      'Someone removed this person from the flow before the message went out.',
    fix: () =>
      at(
        'person',
        'Open person',
        'Nothing is wrong. The next event that starts the flow takes this person in again, unless the flow has a time before someone can enter again.',
      ),
  },
  merged: {
    sentence: () =>
      'This person was merged with another one who was inside the same flow. That place goes on, and this message belonged to the one that ended.',
    fix: () =>
      at(
        'person',
        'Open person',
        'Nothing is wrong. They get the messages of the place that goes on.',
      ),
  },
  version_stopped: {
    sentence: () =>
      'The flow was changed, and everyone on the old version was stopped.',
    fix: () =>
      at(
        'flow',
        'Open flow',
        'Nothing is wrong. New people get the new version.',
      ),
  },
} satisfies Record<string, Explained>

export type ReasonCode = keyof typeof reasons

/** Failures Catalyst names with a sentence of its own, stored in `reason` as it is. */
export const failures = {
  configUnreadable: {
    sentence:
      "This channel's saved credentials can no longer be read: ENCRYPTION_KEY changed. Reconnect it and enter every field again, secrets included.",
    fix: at(
      'channel',
      'Open channel',
      'Enter every field of the channel again, secrets included.',
    ),
  },
  noUnsubscribeUrl: {
    sentence:
      'No unsubscribe link could be made, so nothing was sent: the var PUBLIC_URL is not the address of this app.',
    fix: {
      text: 'Set the var PUBLIC_URL to the address of this app and deploy.',
      link: null,
    },
  },
  templateBroken: {
    sentence:
      "The rule's message has a template that does not parse. Edit the rule and save it again.",
    fix: at('rule', 'Edit message', 'Correct the message and save it.'),
  },
  sourceGone: {
    sentence: 'The event or product behind this delivery no longer exists.',
    fix: { text: 'There is nothing left to send.', link: null },
  },
  /** In place of a provider's words that may quote a sensitive value nobody can look for any more (`Sensitive.words`). */
  wordsWithheld: {
    sentence:
      "The provider's words are not shown, because they may have a sensitive value in them.",
    fix: {
      text: 'Look the message up at the provider: it shows the reason there.',
      link: null,
    },
  },
} satisfies Record<string, { sentence: string; fix: Fix }>

/** `pace`: it is in the line of its channel (docs/CHANNELS.md, "Pace"). `pause`: its rule or flow is paused (docs/RULES.md, "Pause"). */
export type WaitsFor = 'pace' | 'pause'

/** What is needed to explain a delivery: the names `/api` uses. */
export type ExplainedDelivery = {
  status: 'scheduled' | 'queued' | 'sending' | 'sent' | 'skipped' | 'failed'
  reason: string | null
  last_error: string | null
  attempts: number
  /** How often the provider said "not now for this person" and a later try was planned. */
  not_now: number
  due_at: string | null
  /** The end of the last time it was held for its allowed hours. */
  held_until: string | null
  /** What it waits for without a time of its own (`due_at` is `null`), else `null`. */
  waits_for: WaitsFor | null
  delivered_at: string | null
  read_at: string | null
  /** `failed`: it bounced for good. `sent`: only for now, and `last_error` has the provider's words. */
  bounced_at: string | null
  /** When the person marked it as spam. */
  complained_at: string | null
  /** The flow the message comes from, `null` for a rule's. */
  flow_id: string | null
  /** The rule or the flow is deleted. */
  rule_deleted: boolean
  channel_removed: boolean
}

/** A provider's words at the end of a sentence of ours. */
function said(words: string | null): string {
  if (!words) return ''
  return words === failures.wordsWithheld.sentence
    ? ` ${words}`
    : ` The provider said: "${words}".`
}

/** It waits for its allowed hours now. */
function isHeld({ status, due_at, held_until }: ExplainedDelivery): boolean {
  return status === 'scheduled' && due_at !== null && due_at === held_until
}

/** Why a delivery stands where it does. `time` writes an ISO time for the reader. */
export function deliverySentence(
  delivery: ExplainedDelivery,
  time: (iso: string) => string,
): string {
  const { reason, last_error: detail } = delivery
  if (delivery.flow_id !== null && reason === failures.templateBroken.sentence)
    return "The flow's message has a template that does not parse. Edit the flow and publish it again."
  if (reason !== null) {
    return Object.hasOwn(reasons, reason)
      ? reasons[reason as ReasonCode].sentence(detail)
      : reason
  }
  switch (delivery.status) {
    case 'sent':
      if (delivery.complained_at) {
        return `Marked as spam at ${time(delivery.complained_at)}. Nothing more goes to this address.`
      }
      if (delivery.read_at) return `Read at ${time(delivery.read_at)}.`
      if (delivery.delivered_at) {
        return `Delivered at ${time(delivery.delivered_at)}.`
      }
      if (delivery.bounced_at) {
        return `Bounced for now at ${time(delivery.bounced_at)}. It may still arrive, and later messages are sent as usual.${said(detail)}`
      }
      return 'Accepted by the provider, no delivery report'
    case 'scheduled': {
      if (delivery.waits_for === 'pace') {
        return `Its channel sends as many messages as its pace allows, so it waits its turn, at most ${paceWaitHours} hours.${detail ? ` Last error: ${detail}` : ''}`
      }
      if (delivery.waits_for === 'pause') {
        return `Held, because its ${delivery.flow_id === null ? 'rule' : 'flow'} is paused. It goes out on resume if it is at most 24 hours late then.${detail ? ` Last error: ${detail}` : ''}`
      }
      if (!delivery.due_at) return 'Waiting for its time to send.'
      const due = time(delivery.due_at)
      if (isHeld(delivery)) {
        return `Outside its allowed hours, so it waits until ${due}.${detail ? ` Last error: ${detail}` : ''}`
      }
      if (delivery.attempts === 0) {
        return delivery.not_now === 0
          ? `Scheduled for ${due}.`
          : `The provider did not take it for this person now. Trying again at ${due}.${detail ? ` It said: ${detail}` : ''}`
      }
      const next = `Retrying at ${due}, attempt ${delivery.attempts + 1} of ${limits.sendAttempts}.`
      return detail ? `${next} Last error: ${detail}` : next
    }
    case 'queued':
    case 'sending':
      return 'Being sent now.'
    default:
      return ''
  }
}

function rawFix(
  { status, reason, last_error, attempts }: ExplainedDelivery,
  from: Source,
) {
  if (reason === null) {
    return status === 'scheduled' && attempts > 0
      ? at(
          'channel',
          'Open channel',
          'Catalyst tries again by itself. If the error stays, check the channel.',
        )
      : null
  }
  if (Object.hasOwn(reasons, reason)) {
    return reasons[reason as ReasonCode].fix(last_error, from)
  }
  const own = Object.values(failures).find((item) => item.sentence === reason)
  // Anything else is the provider's own answer.
  return (
    own?.fix ??
    at(
      'channel',
      'Open channel',
      "This is the provider's answer. Correct what it names in the channel or the message, then send a test.",
    )
  )
}

/** The one thing to do about it, or `null` when nothing went wrong. */
export function deliveryFix(delivery: ExplainedDelivery): Fix | null {
  const from: Source = delivery.flow_id === null ? 'rule' : 'flow'
  const fix = rawFix(delivery, from)
  if (!fix?.link) return fix
  const { place, label } = fix.link
  const toSource =
    place === 'rule' ||
    place === 'flow' ||
    (place === 'channel' && delivery.channel_removed)
  if (!toSource) return fix
  if (delivery.rule_deleted) {
    return at(
      `new_${from}`,
      `Create a ${from}`,
      `The ${from} was deleted. Create a new one if this message should still go out.`,
    )
  }
  if (place === 'channel') {
    return at(
      from,
      `Open ${from}`,
      `The channel was removed. Choose another one in the ${from}.`,
    )
  }
  return at(from, label, fix.text)
}

/** A skipped or failed message is over: said next to its fix. */
export const notSentAgainSentence =
  'This message is not sent again. A change counts from the next event on.'

export function isOver(delivery: Pick<ExplainedDelivery, 'status'>): boolean {
  return delivery.status === 'skipped' || delivery.status === 'failed'
}

/** One step in the life of a message. */
export type Step = { at: string; text: string }

/** What happened to a delivery, oldest first. */
export function deliverySteps(
  delivery: ExplainedDelivery & {
    rule_name: string | null
    created_at: string
    sent_at: string | null
    updated_at: string
  },
  /** `null` once the event is past its retention. */
  event: { name: string; received_at: string } | null,
  /** When the person entered the flow; `null` for a rule's message. */
  enteredAt: string | null = null,
): Step[] {
  const { status, attempts, not_now, sent_at, delivered_at, read_at } = delivery
  const { bounced_at, complained_at } = delivery
  const steps: Step[] = []
  const from =
    delivery.rule_name === null
      ? `a ${delivery.flow_id === null ? 'rule' : 'flow'}`
      : `"${delivery.rule_name}"`
  if (event)
    steps.push({ at: event.received_at, text: `${event.name} received` })
  if (enteredAt) steps.push({ at: enteredAt, text: `Entered ${from}` })
  steps.push({
    at: delivery.created_at,
    text:
      delivery.flow_id === null
        ? `Matched ${from}`
        : `Reached this message${enteredAt ? '' : ` in ${from}`}`,
  })
  if (sent_at) {
    steps.push({
      at: sent_at,
      text: `Accepted by the provider${attempts > 1 ? ` on attempt ${attempts}` : ''}`,
    })
  }
  if (bounced_at && status === 'sent') {
    steps.push({ at: bounced_at, text: 'Bounced for now' })
  }
  if (delivered_at) steps.push({ at: delivered_at, text: 'Delivered' })
  if (read_at) steps.push({ at: read_at, text: 'Read' })
  const last = delivery.updated_at
  switch (status) {
    case 'skipped':
      steps.push({ at: last, text: 'Skipped' })
      break
    case 'failed':
      if (bounced_at) {
        steps.push({ at: bounced_at, text: 'Bounced' })
        break
      }
      steps.push({
        at: last,
        text: sent_at ? 'The provider could not deliver it' : 'Failed',
      })
      break
    case 'queued':
    case 'sending':
      steps.push({ at: last, text: 'Being sent' })
      break
    case 'scheduled':
      if (isHeld(delivery)) {
        steps.push({ at: last, text: 'Held until its allowed hours' })
      } else if (delivery.waits_for === 'pace') {
        steps.push({ at: last, text: 'Waits for the pace of its channel' })
      } else if (delivery.waits_for === 'pause') {
        steps.push({ at: last, text: 'Held by a pause' })
      } else if (attempts === 0 && not_now > 0) {
        steps.push({ at: last, text: 'The provider said not now' })
      }
      if (attempts > 0 && !isHeld(delivery) && !delivery.waits_for) {
        steps.push({ at: last, text: `Attempt ${attempts} failed` })
      }
      if (delivery.due_at) {
        steps.push({
          at: delivery.due_at,
          text:
            attempts > 0
              ? `Attempt ${attempts + 1} is due`
              : not_now > 0
                ? 'Next try'
                : 'Due to send',
        })
      }
      break
  }
  if (complained_at) steps.push({ at: complained_at, text: 'Marked as spam' })
  return steps
}

/** `"200"` where a number is needed reads `the text "200"`: that is the mistake. */
function valueWords(value: string, other: string | undefined): string {
  const isText = value.startsWith('"')
  return isText && other !== undefined && !other.startsWith('"')
    ? `the text ${value}`
    : value
}

function needWords(op: string | undefined, needed: string): string {
  switch (op) {
    case 'neq':
      return `must not be ${needed}`
    case 'gt':
      return `needs more than ${needed}`
    case 'gte':
      return `needs at least ${needed}`
    case 'lt':
      return `needs less than ${needed}`
    case 'lte':
      return `needs at most ${needed}`
    case 'contains':
      return `needs to contain ${needed}`
    case 'exists':
      return 'needs to be set'
    case 'not_exists':
      return 'must not be set'
    default:
      return `needs ${needed}`
  }
}

/** "properties.total was 200, needs at least 1000." */
export function conditionSentence(
  outcome: Extract<Outcome, { result: 'condition_failed' }>,
): string {
  const { path, op, found, needed } = outcome
  if (path === undefined) {
    return 'flow_id' in outcome
      ? 'Its conditions cannot be read. Open the flow and publish it again.'
      : 'Its conditions cannot be read. Open the rule and save it again.'
  }
  const was =
    found === undefined || found === 'null'
      ? 'was not set'
      : `was ${valueWords(found, needed)}`
  const need = needWords(
    op,
    needed === undefined
      ? ''
      : // Of a hidden value nothing is said, not even that it is no text.
        valueWords(needed, found === hidden ? undefined : found),
  )
  return `${path} ${was}, ${need}.`
}

export const tooOldSentence =
  'This event happened more than 24 hours before it reached Catalyst, and an event that old starts no rule and no flow.'

export const tooOldForFlowSentence =
  'This event happened more than 24 hours before it reached Catalyst, and an event that old starts no flow.'

/** Why this event would not take the person through the flow now. */
export function exitEventSentence(eventName: string): string {
  return `The person did ${eventName} after this event, and that ends the flow.`
}

/** The flow keeps some people out to compare them with the others (`holdout_percent`). */
export const heldOutSentence =
  'Held out: the flow keeps this person out, to compare them with the people who enter.'

/** The flow has a time in which nobody enters twice (`no_reentry_seconds`). */
export const enteredRecentlySentence =
  'The person entered this flow a short while ago, and it does not take them in again that soon.'

/** A flow with a key needs its value in the event. */
export const keyMissingSentence = (key: string): string =>
  `This event has no usable ${key}, and the flow needs one to know which run it is about.`

/** Why a flow's "has done X since entering" does not hold. */
export function eventConditionSentence(condition: {
  event: string
  op: 'happened' | 'not_happened'
}): string {
  return condition.op === 'happened'
    ? `${condition.event} has not happened since this event.`
    : `${condition.event} happened since this event.`
}

const foundWords: Record<MessageState, string> = {
  not_sent: 'was not sent',
  sent: 'was sent, or may have been',
  delivered: 'was delivered, not read',
  read: 'was read',
}

/** What a condition found when it asked for a message. `name` is "the message in step 2". */
export function messageFoundSentence(name: string, state: MessageState) {
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${foundWords[state]}.`
}

/** What a condition found when it asked whether the person can be reached. */
export function reachFoundSentence(medium: string, state: ReachState): string {
  switch (state) {
    case 'reachable':
      return `The person could be reached on ${medium}.`
    case 'no_address':
      return `The person has no address for ${medium}.`
    case 'bounced':
      return reasons.address_bounced.sentence(medium)
    case 'unsubscribed':
      return reasons.unsubscribed.sentence(medium)
  }
}

/** For Test, which sends nothing: what it takes a message for that a condition asks about. */
export function assumedSentence(name: string, sends: boolean): string {
  return sends
    ? `Test counts ${name} as sent, delivered and not read.`
    : `Test counts ${name} as not sent, because it would be skipped.`
}

export const sampleSentence =
  'Nothing. This is a sample event sent from Home, and a sample starts no rule and no flow.'

/** One result of an event as a sentence. `rule` is the name of the rule or flow. */
export function outcomeSentence(outcome: Outcome, rule: string): string {
  switch (outcome.result) {
    case 'matched':
      return `${rule}: ${'flow_id' in outcome ? 'started' : 'matched'}.`
    case 'condition_failed':
      return `${rule}: ${'flow_id' in outcome ? 'not started' : 'not sent'}. ${conditionSentence(outcome)}`
    case 'already_in_flow':
      return `${rule}: not started. The person was already in this flow.`
    case 'entered_recently':
      return `${rule}: not started. ${enteredRecentlySentence}`
    case 'held_out':
      return `${rule}: not started. ${heldOutSentence}`
    case 'too_old':
      return `Nothing was sent. ${tooOldSentence}`
    case 'more':
      return `and ${outcome.count} more`
  }
}

export function noListenerSentence(eventName: string): string {
  return `No rule or flow listens to ${eventName}.`
}

/** One thing that happened to a person in a flow, its messages left out: they say it themselves. */
export type FlowMoment =
  | { what: 'entered' }
  | { what: 'held_out' }
  | { what: 'waited'; seconds: number }
  | {
      what: 'checked'
      /** The condition in words. */
      asked: string
      held: boolean
      /** What it found of messages and mediums, a sentence for each. */
      found: string[]
    }
  /** `reason` is `null` for who came to the end. */
  | { what: 'left'; reason: string | null }

const leftSentences: Record<RunEnd, string> = {
  exit_event_happened: 'Left: the person did an exit event of the flow.',
  flow_off: 'Left: the flow was stopped or deleted.',
  held_too_long:
    'Left: flows were paused, and this person was more than 24 hours late when they went on.',
  event_gone: 'Left: the event that started it was removed.',
  removed_from_flow: 'Left: someone removed this person from the flow.',
  merged:
    'Left: they were merged with a person who was inside this flow too, and that place goes on.',
  version_stopped:
    'Left: the flow was changed, and everyone on the old version was stopped.',
}

export function flowMomentSentence(moment: FlowMoment): string {
  switch (moment.what) {
    case 'entered':
      return 'Entered the flow.'
    case 'held_out':
      return heldOutSentence
    case 'waited':
      return `Waited ${durationLabel(moment.seconds)}.`
    case 'checked':
      return [
        `Checked "${moment.asked}": ${moment.held ? 'yes' : 'no'}.`,
        ...moment.found,
      ].join(' ')
    case 'left':
      if (moment.reason === null) return 'Came to the end of the flow.'
      return Object.hasOwn(leftSentences, moment.reason)
        ? leftSentences[moment.reason as RunEnd]
        : 'Left the flow.'
  }
}

export const notRecordedSentence =
  'Not recorded. This event arrived before Catalyst kept results, or it is being read right now.'

/** What an event did when that is one sentence for the whole event, or `null` when each rule has its own. */
export function wholeEventSentence(event: {
  name: string
  sample: boolean
  outcomes: readonly unknown[] | null
}): string | null {
  if (event.sample) return sampleSentence
  if (event.outcomes === null) return notRecordedSentence
  return event.outcomes.length === 0 ? noListenerSentence(event.name) : null
}
