import { addressOf } from './addresses'
import { isBounced } from './bounces'
import { type ChannelAdapter, getChannel } from './channels'
import type { Bindings } from './env'
import {
  conditionSentence,
  type Fix,
  type ReasonCode,
  reasons,
  stillSendsSentence,
  tooOldSentence,
} from './explain'
import { limits } from './limits'
import { currentId, currentUserId } from './merges'
import { type CapStanding, readCap } from './message-cap'
import { laterUnlessEvent } from './pipeline/dispatch'
import {
  type Condition,
  conditionHolds,
  storedConditions,
  tooOld,
} from './pipeline/match'
import { type PreviewField, previewMessage } from './pipeline/message'
import { ruleOutcome, shownOutcome } from './pipeline/outcomes'
import { type Sensitive, sensitiveOf } from './sensitive'
import { stopsMessage, unsubscribedReach } from './suppressions'
import { unsubscribeUrlFor } from './unsubscribe/token'

/**
 * Trying a rule before it is on (docs/RULES.md): Test, on one event, and how
 * many events it would match. Neither sends anything nor makes a delivery.
 */

type Json = Record<string, unknown>

export function parseObject(raw: string | null | undefined): Json {
  if (!raw) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Json)
      : {}
  } catch {
    return {}
  }
}

/** The stored conditions, or `null` when they cannot be read; such a rule matches nothing. */
function readConditions(raw: string): Condition[] | null {
  try {
    const parsed = storedConditions.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export type TriedEvent = {
  eventId: string
  name: string
  userId: string
  occurredAt: number
  receivedAt: number
  properties: string
}

/**
 * The message as this event and its user would fill it in now. `fields` has dots
 * for the sensitive values. `properties` and `traits` are as they are, for the
 * checks: show them through `sensitive` only.
 */
export async function fillMessage(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  message: Json,
  event: TriedEvent,
): Promise<{
  properties: Json
  traits: Json
  fields: PreviewField[]
  sensitive: Sensitive
}> {
  const userId = await currentUserId(env, productId, event.userId)
  const [profile, product, unsubscribeUrl] = await Promise.all([
    env.DB.prepare(
      `SELECT traits FROM profiles WHERE product_id = ?1 AND user_id = ?2`,
    )
      .bind(productId, userId)
      .first<{ traits: string }>(),
    env.DB.prepare('SELECT name, sensitive_keys FROM products WHERE id = ?1')
      .bind(productId)
      .first<{ name: string; sensitive_keys: string | null }>(),
    adapter.recipientTrait
      ? unsubscribeUrlFor(env, {
          productId,
          medium: adapter.medium,
          userId,
        })
      : null,
  ])
  const traits = parseObject(profile?.traits)
  const properties = parseObject(event.properties)
  const sensitive = sensitiveOf(product?.sensitive_keys)
  return {
    properties,
    traits,
    sensitive,
    fields: previewMessage(adapter.messageFields, message, {
      event: { name: event.name, properties },
      user: { id: userId, traits },
      product: { name: product?.name ?? '' },
      unsubscribe_url: unsubscribeUrl,
      shown: sensitive.shown,
    }),
  }
}

/** One thing that keeps the message from going out. */
export type Stop = {
  code: ReasonCode | 'condition_failed' | 'too_old' | 'template_broken'
  sentence: string
  fix: Fix | null
}

function stop(code: ReasonCode, detail: string | null = null): Stop {
  return {
    code,
    sentence: reasons[code].sentence(detail),
    fix: reasons[code].fix(detail, 'rule'),
  }
}

/** The address a message of this kind would go to, `null` without one. */
export const sendsTo = (adapter: ChannelAdapter, traits: Json) =>
  adapter.recipientTrait ? addressOf(traits, adapter.recipientTrait) : null

/** What would keep one filled-in message from this person, in the order a send checks it. */
export async function messageStops(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  userId: string,
  { traits, fields }: { traits: Json; fields: PreviewField[] },
  /** `null`: none, or the message does not count for it. */
  cap: CapStanding | null,
  transactional: boolean,
): Promise<{
  stops: Stop[]
  /** Why it goes out although the person unsubscribed from marketing. */
  note: string | null
}> {
  const stops: Stop[] = []
  let note: string | null = null
  if (adapter.recipientTrait) {
    const to = sendsTo(adapter, traits)
    if (to === null) {
      stops.push(stop('no_address', adapter.recipientTrait))
    }
    if (await isBounced(env, productId, adapter, to)) {
      stops.push(stop('address_bounced', adapter.medium))
    }
    const recipient = { productId, medium: adapter.medium, userId }
    const reach = await unsubscribedReach(env, recipient, adapter, to)
    if (stopsMessage(env, reach, transactional)) {
      stops.push(stop('unsubscribed', adapter.medium))
    } else if (reach !== null) note = stillSendsSentence(adapter.medium)
  }
  for (const path of new Set(fields.flatMap((field) => field.missing))) {
    stops.push(stop('missing_variable', path))
  }
  if (cap && cap.sent >= cap.messages) {
    stops.push(stop('frequency_cap', adapter.medium))
  }
  return { stops, note }
}

export type TriedRule = {
  id: string
  conditions: string
  unlessEvent: string | null
  message: string
  transactional: boolean
}

/**
 * What the rule would do with this event if it came in now: the filled-in
 * message, and everything that would stop it, in the order a send checks it.
 */
export async function tryRule(
  env: Bindings,
  productId: string,
  rule: TriedRule,
  /** The rule's channel, `null` when it was removed. */
  channel: { kind: string } | null,
  event: TriedEvent,
  now: number,
) {
  const adapter = channel ? getChannel(channel.kind) : null
  if (!adapter) {
    return {
      traits: {} as Json,
      fields: [] as PreviewField[],
      stops: [stop('channel_removed')],
      note: null,
    }
  }
  const { properties, traits, fields, sensitive } = await fillMessage(
    env,
    productId,
    adapter,
    parseObject(rule.message),
    event,
  )

  const stops: Stop[] = []
  if (tooOld(event.occurredAt, event.receivedAt)) {
    stops.push({ code: 'too_old', sentence: tooOldSentence, fix: null })
  }
  const conditions = readConditions(rule.conditions)
  // Each on its own, so a person sees all that fail and not only the first.
  for (const checked of conditions?.map((one) => [one]) ?? [null]) {
    const outcome = ruleOutcome(rule.id, checked, { properties, traits })
    if (outcome.result !== 'condition_failed') continue
    stops.push({
      code: 'condition_failed',
      sentence: conditionSentence(shownOutcome(outcome, sensitive)),
      fix: {
        text: 'The rule asks for this. Change its conditions if this event should send.',
        link: { place: 'rule', label: 'Edit rule' },
      },
    })
  }
  if (
    rule.unlessEvent !== null &&
    (await laterUnlessEvent(
      env,
      productId,
      event.userId,
      rule.unlessEvent,
      event.occurredAt,
    ))
  ) {
    stops.push(stop('unless_event_happened', rule.unlessEvent))
  }
  const found = await messageStops(
    env,
    productId,
    adapter,
    event.userId,
    { traits, fields },
    rule.transactional
      ? null
      : await readCap(
          env,
          productId,
          adapter,
          { userId: event.userId, to: sendsTo(adapter, traits) },
          now,
        ),
    rule.transactional,
  )
  stops.push(...found.stops)
  for (const { error } of fields) {
    if (error === null) continue
    stops.push({
      code: 'template_broken',
      sentence: error,
      fix: {
        text: 'Correct the message and save the rule.',
        link: { place: 'rule', label: 'Edit message' },
      },
    })
  }
  return {
    /** For the screen, with dots for the sensitive ones. */
    traits: sensitive.traits(traits),
    fields,
    stops,
    note: found.note,
  }
}

export type Reach = {
  /** Events of the rule's name in the last 7 days. */
  arrived: number
  /** The latest ones its conditions were tried on, at most 500, and how many held. */
  tried: number
  matched: number
}

/** How many people sent this event in the days `ruleReach` counts. */
export async function peopleReached(
  env: Bindings,
  productId: string,
  eventName: string,
  now: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT count(DISTINCT user_id) AS n FROM events
     WHERE product_id = ?1 AND name = ?2 AND received_at > ?3 AND sample = 0`,
  )
    .bind(productId, eventName, now - limits.reachDays * 24 * 60 * 60 * 1000)
    .first<{ n: number }>()
  return row?.n ?? 0
}

/** How often a rule's event comes in, and how many of the latest it would match. Samples are left out. */
export async function ruleReach(
  env: Bindings,
  productId: string,
  rule: { eventName: string; conditions: string },
  now: number,
): Promise<Reach> {
  const [arrived, latest] = await Promise.all([
    env.DB.prepare(
      `SELECT count(*) AS n FROM events
       WHERE product_id = ?1 AND name = ?2 AND received_at > ?3 AND sample = 0`,
    )
      .bind(
        productId,
        rule.eventName,
        now - limits.reachDays * 24 * 60 * 60 * 1000,
      )
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT e.occurred_at, e.received_at, e.properties, p.traits
       FROM (
         SELECT * FROM events
         WHERE product_id = ?1 AND name = ?2 AND sample = 0
         ORDER BY received_at DESC LIMIT ?3
       ) e
       LEFT JOIN profiles p ON p.product_id = e.product_id AND p.user_id = ${currentId('e.product_id', 'e.user_id')}`,
    )
      .bind(productId, rule.eventName, limits.reachEvents)
      .all<{
        occurred_at: number
        received_at: number
        properties: string
        traits: string | null
      }>(),
  ])
  const conditions = readConditions(rule.conditions)
  const matched = latest.results.filter((row) => {
    if (!conditions || tooOld(row.occurred_at, row.received_at)) return false
    const input = {
      properties: parseObject(row.properties),
      traits: parseObject(row.traits),
    }
    return conditions.every((condition) => conditionHolds(condition, input))
  }).length
  return { arrived: arrived?.n ?? 0, tried: latest.results.length, matched }
}
