import { addressOf, addressSpelling } from '../addresses'
import { bounceAddress, isBounced } from '../bounces'
import {
  type ChannelAdapter,
  type EventRow,
  getChannel,
  type SendResult,
} from '../channels'
import { decryptString } from '../crypto'
import type { Bindings } from '../env'
import { failures, type ReasonCode } from '../explain'
import type { Flow } from '../flows/definition'
import { findMessage } from '../flows/walk'
import { limits } from '../limits'
import { currentId, idsOfPerson } from '../merges'
import { countedBy, countedTo } from '../message-cap'
import { hoursFor } from '../person-hours'
import { previewOn } from '../preview'
import { opensAt, type SendHours } from '../send-hours'
import { sensitiveOf } from '../sensitive'
import { stopsMessage, unsubscribedReach } from '../suppressions'
import type { TemplateValues } from '../template'
import { unsubscribeUrlFor } from '../unsubscribe/token'
import { eventsSince, isLate, type RunEnd } from './flow-runs'
import { cappedJson, renderMessage } from './message'
import { notNow } from './not-now'
import {
  type ChannelPace,
  clearLine,
  leaveLine,
  paceOf,
  placeLeft,
  takePlace,
  toLine,
} from './pace'
import { park } from './pause'
import { applyReplies } from './replies'

/**
 * The sends consumer for one delivery (PRD section 6, `dispatch`): claim it,
 * check it, render it, call the adapter once, write the result.
 *
 * A retryable failure goes back to `scheduled` on the retry ladder
 * (`resultUpdate`, the one place that decides); the cron sends it again when
 * it is due.
 */

/** The skip reasons. `explain.ts` has a sentence and a fix for each. */
export type SkipReason = Extract<
  ReasonCode,
  | 'rule_off'
  | 'channel_removed'
  | 'unless_event_happened'
  | 'no_address'
  | 'address_bounced'
  | 'unsubscribed'
  | 'missing_variable'
  | 'frequency_cap'
  | Exclude<RunEnd, 'event_gone'>
>

type DeliveryRow = {
  id: string
  product_id: string
  rule_id: string
  event_id: string
  user_id: string
  channel_id: string
  attempts: number
  due_at: number
  /** Both set on a flow's message. */
  flow_run_id: string | null
  flow_step_id: string | null
  /** The cron let it go from the line of this channel (`pace.ts`), where it had this time. */
  paced_on: string | null
  paced_from: number | null
}

type RuleRow = {
  id: string
  name: string
  unless_event: string | null
  channel_id: string
  message: string
  retry_hours: string | null
  /** 1 for a transactional message: only an unsubscribe from everything stops it, and it has no unsubscribe link. */
  transactional: number
  enabled: number
  deleted_at: number | null
  /** Its messages are held (`pause.ts`). */
  paused_at: number | null
  /** Only a flow's message has these. */
  send_hours?: SendHours
  not_counted?: true
}

type ChannelRow = ChannelPace & {
  kind: string
  config_enc: string
}

type StoredEvent = {
  event_id: string
  name: string
  user_id: string
  occurred_at: number
  received_at: number
  properties: string
}

function parseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** Whether the user did the "unless" event after `occurredAt`. */
export async function laterUnlessEvent(
  env: Bindings,
  productId: string,
  userId: string,
  name: string,
  occurredAt: number,
): Promise<boolean> {
  const later = await env.DB.prepare(
    `SELECT 1 AS hit FROM events
     WHERE product_id = ?1 AND user_id IN ${idsOfPerson('?1', '?2')} AND name = ?3 AND occurred_at > ?4
     LIMIT 1`,
  )
    .bind(productId, userId, name, occurredAt)
    .first<{ hit: number }>()
  return later !== null
}

/** The adapter's `send`, cut off after the send timeout; a throw is a retryable failure. */
async function sendWithTimeout(
  adapter: ChannelAdapter,
  input: Parameters<ChannelAdapter['send']>[0],
): Promise<SendResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<SendResult>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          ok: false,
          retryable: true,
          noAnswer: true,
          reason: `The channel did not answer within ${limits.sendTimeoutMs / 1000} seconds.`,
        }),
      limits.sendTimeoutMs,
    )
  })
  try {
    return await Promise.race([
      adapter.send(input).catch(
        (error: unknown): SendResult => ({
          ok: false,
          retryable: true,
          noAnswer: true,
          reason: 'The channel failed with an unexpected error.',
          detail: error instanceof Error ? error.message : undefined,
        }),
      ),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type Writer = {
  env: Bindings
  row: DeliveryRow
  now: number
}

/** Ends a claimed delivery as `skipped`. Only a row still `sending` is changed. */
async function skip(
  { env, row, now }: Writer,
  reason: SkipReason,
  detail: string | null,
  extra: { channelId?: string; toAddress?: string | null } = {},
): Promise<void> {
  await env.DB.prepare(
    `UPDATE deliveries SET status = 'skipped', reason = ?2, last_error = ?3, lease_until = NULL,
       channel_id = coalesce(?4, channel_id), to_address = coalesce(?5, to_address), updated_at = ?6
     WHERE id = ?1 AND status = 'sending'`,
  )
    .bind(
      row.id,
      reason,
      detail,
      extra.channelId ?? null,
      extra.toAddress ?? null,
      now,
    )
    .run()
}

/**
 * Outside its allowed hours: back to `scheduled` until they open, and this was
 * no attempt. `dispatch` makes every check again then. A flow that was stopped
 * has nothing waiting, so its message ends here.
 */
async function hold(writer: Writer, until: number): Promise<void> {
  const { env, row, now } = writer
  const held = await env.DB.prepare(
    `UPDATE deliveries SET status = 'scheduled', due_at = ?2, held_until = ?2,
       attempts = attempts - 1, lease_until = NULL, updated_at = ?3,
       ${leaveLine('?3')}, paced_from = NULL
     WHERE id = ?1 AND status = 'sending' AND stopped_as IS NULL
     RETURNING id`,
  )
    .bind(row.id, until, now)
    .first()
  if (held === null) await skipStopped(writer)
}

/** Ends a message whose flow was stopped while it was about to go out, where it would have to wait. */
async function skipStopped(writer: Writer): Promise<void> {
  const { env, row } = writer
  const stopped = await env.DB.prepare(
    'SELECT stopped_as FROM deliveries WHERE id = ?1',
  )
    .bind(row.id)
    .first<{ stopped_as: 'flow_off' | 'version_stopped' | null }>()
  await skip(writer, stopped?.stopped_as ?? 'flow_off', null)
}

/** Ends a claimed delivery as `failed` without an adapter call (a channel whose config no longer opens). */
async function fail(
  { env, row, now }: Writer,
  reason: string,
  detail: string | null,
  channelId: string,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE deliveries SET status = 'failed', reason = ?2, last_error = ?3, lease_until = NULL,
       channel_id = ?4, updated_at = ?5
     WHERE id = ?1 AND status = 'sending'`,
  )
    .bind(row.id, reason, detail, channelId, now)
    .run()
}

/** The adapter's sentence, with its detail when it gave one: what `last_error` keeps between attempts. */
function errorText(result: Extract<SendResult, { ok: false }>): string {
  return result.detail ? `${result.reason} (${result.detail})` : result.reason
}

/** How long after failed attempt `attempts` (1 to 5) the next one is due, or `null` when none is left. */
export function retryDelayMs(attempts: number): number | null {
  if (attempts < 1 || attempts >= limits.sendAttempts) return null
  return limits.retryDelaysMs[attempts - 1] ?? null
}

/**
 * The adapter's answer as one `UPDATE`: `sent`; `failed` when it is not
 * retryable; back to `scheduled` on the retry ladder while attempts are left;
 * `failed: retries_exhausted` after the last attempt. "Not now for this person"
 * goes on the message's slow ladder instead, when it has one.
 */
function resultUpdate(
  env: Bindings,
  row: DeliveryRow,
  retryHours: string | null,
  result: SendResult,
  now: number,
): D1PreparedStatement {
  if (result.ok) {
    return env.DB.prepare(
      `UPDATE deliveries SET status = 'sent', reason = NULL, last_error = NULL, lease_until = NULL,
         provider_message_id = ?2, sent_at = ?3, updated_at = ?3, provider_address = ?4, route = ?5
       WHERE id = ?1 AND status = 'sending'`,
    ).bind(
      row.id,
      result.providerMessageId,
      now,
      result.providerAddress ?? null,
      result.route ?? null,
    )
  }
  if (result.notNow && retryHours !== null) {
    const { reason, detail = null } = result
    return notNow(
      env,
      { reason, detail },
      now,
      `id = ?4 AND status = 'sending'`,
      row.id,
    )
  }
  // Kept for good: a later refusal says nothing about the try that got no answer.
  const maybe = result.noAnswer ? 'may_be_sent = 1,' : ''
  if (result.retryable) {
    const delay = retryDelayMs(row.attempts)
    if (delay === null) {
      return env.DB.prepare(
        `UPDATE deliveries SET ${maybe} status = 'failed', reason = 'retries_exhausted', last_error = ?2, lease_until = NULL, updated_at = ?3
         WHERE id = ?1 AND status = 'sending'`,
      ).bind(row.id, errorText(result), now)
    }
    return env.DB.prepare(
      `UPDATE deliveries SET ${maybe} status = 'scheduled', reason = NULL, last_error = ?2, due_at = ?3, lease_until = NULL, updated_at = ?4
       WHERE id = ?1 AND status = 'sending'`,
    ).bind(row.id, errorText(result), now + delay, now)
  }
  const bounced = result.bounced ? 'bounced_at = ?4,' : ''
  return env.DB.prepare(
    `UPDATE deliveries SET ${maybe} ${bounced} status = 'failed', reason = ?2, last_error = ?3, lease_until = NULL, updated_at = ?4
     WHERE id = ?1 AND status = 'sending'`,
  ).bind(row.id, result.reason, result.detail ?? null, now)
}

/**
 * A flow's message as the rule it would be, or why it is not sent. Its run
 * decides that, not the flow: a message of a run that is active or came to its
 * end goes out also when the flow is off. The message is the one of the version
 * the person entered, whatever was published since.
 */
async function flowMessage(
  env: Bindings,
  row: DeliveryRow & { flow_run_id: string },
  now: number,
): Promise<RuleRow | { skip: SkipReason; detail: string | null } | 'gone'> {
  const run = await env.DB.prepare(
    `SELECT f.id, f.name, f.paused_at, r.status, r.exit_reason, v.definition, e.occurred_at AS entered_at
     FROM flow_runs r
     JOIN products p ON p.id = r.product_id AND p.deleted_at IS NULL
     JOIN flows f ON f.id = r.flow_id
     JOIN flow_versions v ON v.id = r.version_id
     LEFT JOIN events e ON e.product_id = r.product_id AND e.event_id = r.event_id
     WHERE r.id = ?1 AND r.product_id = ?2`,
  )
    .bind(row.flow_run_id, row.product_id)
    .first<{
      id: string
      name: string
      paused_at: number | null
      status: 'active' | 'finished' | 'ended'
      exit_reason: RunEnd | null
      definition: string
      entered_at: number | null
    }>()
  if (!run) return { skip: 'flow_off', detail: null }
  if (run.entered_at === null || run.exit_reason === 'event_gone') return 'gone'
  const flow = JSON.parse(run.definition) as Flow
  const step = findMessage(flow.steps, row.flow_step_id ?? '')
  const message = step && {
    id: run.id,
    name: run.name,
    unless_event: null,
    channel_id: step.channel_id,
    message: JSON.stringify(step.message),
    retry_hours: step.retry_hours ? JSON.stringify(step.retry_hours) : null,
    transactional: step.transactional ? 1 : 0,
    enabled: 1,
    deleted_at: null,
    paused_at: run.paused_at,
    send_hours: step.send_hours,
    not_counted: flow.not_counted,
  }
  // Held whatever happened: it is checked when the flow goes on.
  if (message && run.paused_at !== null) return message

  // Read now, so the order the events arrived in does not matter. Also for an
  // ended run: the reason then names the event.
  const happened = await eventsSince(
    env,
    row.product_id,
    row.user_id,
    flow.exit_events,
    run.entered_at,
    { key: flow.key, eventId: row.event_id },
  )
  const exit = flow.exit_events.find((name) => happened.has(name))
  if (exit !== undefined) return { skip: 'exit_event_happened', detail: exit }
  if (run.status === 'ended') {
    return { skip: run.exit_reason ?? 'flow_off', detail: null }
  }
  if (isLate(row.due_at, now)) return { skip: 'held_too_long', detail: null }

  return message ?? { skip: 'flow_off', detail: null }
}

/** Read after the claim, and the person may have been merged since: then it is the profile they have now. */
const traitsOfPerson = `SELECT traits FROM profiles WHERE product_id = ?1 AND user_id = ${currentId('?1', '?2')}`

/** The allowed hours for the person of the message. Their traits are read only when the hours ask for one. */
async function hoursOf(
  env: Bindings,
  row: DeliveryRow,
  hours: SendHours,
): Promise<SendHours> {
  if (hours.time_zone_trait === undefined) return hours
  const traits = await env.DB.prepare(traitsOfPerson)
    .bind(row.product_id, row.user_id)
    .first<string>('traits')
  return hoursFor(hours, parseObject(traits))
}

export async function dispatch(
  env: Bindings,
  id: string,
  now: number,
): Promise<void> {
  // 1. Claim: only a `queued` row, and only one consumer gets it. While flows
  // are off their messages are held: the row stays as it is, and the cron
  // publishes it again once they are on.
  const row = await env.DB.prepare(
    `UPDATE deliveries SET status = 'sending', attempts = attempts + 1, lease_until = ?2, updated_at = ?3
     WHERE id = ?1 AND status = 'queued' AND (flow_run_id IS NULL OR ?4)
     RETURNING id, product_id, rule_id, event_id, user_id, channel_id, attempts, due_at, flow_run_id, flow_step_id, paced_on, paced_from`,
  )
    .bind(id, now + limits.leaseSendingMs, now, previewOn(env, 'flows') ? 1 : 0)
    .first<DeliveryRow>()
  if (!row) return
  const writer: Writer = { env, row, now }

  // 2. Checks, in order, on the state at this moment.
  const { flow_run_id } = row
  let rule: RuleRow | null
  if (flow_run_id !== null) {
    const found = await flowMessage(env, { ...row, flow_run_id }, now)
    if (found === 'gone') {
      return fail(writer, failures.sourceGone.sentence, null, row.channel_id)
    }
    if ('skip' in found) return skip(writer, found.skip, found.detail)
    rule = found
    if (rule.send_hours) {
      const hours = await hoursOf(env, row, rule.send_hours)
      const opens = opensAt(hours, now)
      if (opens > now) return hold(writer, opens)
    }
  } else {
    // A deleted product has no live rule: its waiting deliveries end here.
    rule = await env.DB.prepare(
      `SELECT r.id, r.name, r.unless_event, r.channel_id, r.message, r.retry_hours, r.transactional, r.enabled, r.deleted_at, r.paused_at
       FROM rules r JOIN products p ON p.id = r.product_id AND p.deleted_at IS NULL
       WHERE r.id = ?1 AND r.product_id = ?2`,
    )
      .bind(row.rule_id, row.product_id)
      .first<RuleRow>()
    if (!rule || rule.deleted_at !== null || rule.enabled !== 1) {
      return skip(writer, 'rule_off', null)
    }
  }
  if (rule.paused_at !== null) {
    const held = await park(env, row, now)
    return held === null ? skipStopped(writer) : undefined
  }

  // The rule's channel now, not when the event arrived.
  const channel = await env.DB.prepare(
    `SELECT id, product_id, kind, config_enc, pace_per_minute, pace_per_day FROM channels WHERE id = ?1 AND product_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(rule.channel_id, row.product_id)
    .first<ChannelRow>()
  const adapter = channel ? getChannel(channel.kind) : null
  if (!channel || !adapter) {
    return skip(writer, 'channel_removed', null, { channelId: rule.channel_id })
  }

  const [event, profile, product] = await Promise.all([
    env.DB.prepare(
      `SELECT event_id, name, user_id, occurred_at, received_at, properties FROM events WHERE product_id = ?1 AND event_id = ?2`,
    )
      .bind(row.product_id, row.event_id)
      .first<StoredEvent>(),
    env.DB.prepare(traitsOfPerson)
      .bind(row.product_id, row.user_id)
      .first<{ traits: string }>(),
    env.DB.prepare(
      'SELECT id, name, sensitive_keys FROM products WHERE id = ?1',
    )
      .bind(row.product_id)
      .first<{ id: string; name: string; sensitive_keys: string | null }>(),
  ])
  if (!event || !product) {
    return fail(writer, failures.sourceGone.sentence, null, channel.id)
  }

  // "Unless": read now from `events`, so the order the two events arrived in does not matter.
  if (rule.unless_event !== null) {
    const later = await laterUnlessEvent(
      env,
      row.product_id,
      row.user_id,
      rule.unless_event,
      event.occurred_at,
    )
    if (later) {
      return skip(writer, 'unless_event_happened', rule.unless_event, {
        channelId: channel.id,
      })
    }
  }

  const traits = parseObject(profile?.traits)
  const transactional = rule.transactional === 1

  // Only a kind with a per-user address has something to unsubscribe from.
  let to: string | null = null
  let unsubscribeUrl: string | null = null
  if (adapter.recipientTrait) {
    to = addressOf(traits, adapter.recipientTrait)
    if (to === null) {
      return skip(writer, 'no_address', adapter.recipientTrait, {
        channelId: channel.id,
      })
    }
    const recipient = {
      productId: row.product_id,
      medium: adapter.medium,
      userId: row.user_id,
    }
    const [bounced, reach] = await Promise.all([
      isBounced(env, row.product_id, adapter, to),
      unsubscribedReach(env, recipient, adapter, to),
    ])
    if (bounced) {
      return skip(writer, 'address_bounced', adapter.medium, {
        channelId: channel.id,
        toAddress: to,
      })
    }
    if (stopsMessage(env, reach, transactional)) {
      return skip(writer, 'unsubscribed', adapter.medium, {
        channelId: channel.id,
        toAddress: to,
      })
    }
    if (!transactional) {
      unsubscribeUrl = await unsubscribeUrlFor(env, recipient)
      if (unsubscribeUrl === null) {
        const { sentence } = failures.noUnsubscribeUrl
        return fail(writer, sentence, null, channel.id)
      }
    }
  }

  const properties = parseObject(event.properties)
  const values: TemplateValues = {
    event: { name: event.name, properties },
    user: { id: row.user_id, traits },
    product: { name: product.name },
    unsubscribe_url: unsubscribeUrl,
  }
  const sensitive = sensitiveOf(product.sensitive_keys)
  let rendered: ReturnType<typeof renderMessage>
  /** The copy that is kept, with dots for the sensitive values. */
  let kept: ReturnType<typeof renderMessage>
  try {
    const message = parseObject(rule.message)
    rendered = renderMessage(adapter.messageFields, message, values)
    kept =
      sensitive.keys.length === 0
        ? rendered
        : renderMessage(adapter.messageFields, message, {
            ...values,
            shown: sensitive.shown,
          })
  } catch (error) {
    return fail(
      writer,
      failures.templateBroken.sentence,
      error instanceof Error ? error.message : null,
      channel.id,
    )
  }
  if (!rendered.ok || !kept.ok) {
    const missing = rendered.ok ? null : rendered.missing
    return skip(writer, 'missing_variable', missing, {
      channelId: channel.id,
      toAddress: to,
    })
  }

  let config: Record<string, unknown>
  try {
    config = parseObject(
      await decryptString(env.ENCRYPTION_KEY, channel.config_enc, channel.id),
    )
  } catch {
    const { sentence } = failures.configUnreadable
    await env.DB.prepare(
      `UPDATE channels SET status = 'error', status_reason = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL`,
    )
      .bind(channel.id, sentence, now)
      .run()
    return fail(writer, sentence, null, channel.id)
  }

  // Stored before the call, so a crash mid-send still shows what was being sent.
  // The last check is part of it: of two messages for the last place under the
  // cap, whichever is written first takes it.
  const { medium } = adapter
  const countedOn = rule.not_counted || transactional ? null : medium
  const address = countedTo(adapter, to)
  const underCap = `NOT EXISTS (
       SELECT 1 FROM message_caps c
       WHERE c.product_id = deliveries.product_id AND c.medium = ?7
         AND ${countedBy({ userId: 'deliveries.user_id', address: '?8', now: '?5', except: '?1' })} >= c.messages
     )`
  const pace = paceOf(channel)
  const place = pace
    ? placeLeft(
        env,
        channel,
        pace,
        {
          transactional,
          time: row.paced_from ?? row.due_at,
          hadItsTurn: row.paced_on === channel.id,
        },
        now,
        10,
      )
    : null
  const start = env.DB.prepare(
    `UPDATE deliveries SET channel_id = ?2, to_address = ?3, rendered = ?4, updated_at = ?5,
       retry_hours = ?6, first_tried_at = coalesce(first_tried_at, ?5),
       counted_on = ?7, counted_at = CASE WHEN ?7 IS NULL THEN NULL ELSE ?5 END,
       counted_to = CASE WHEN ?7 IS NULL THEN NULL ELSE ?8 END, transactional = ?9, ${clearLine}
     WHERE id = ?1 AND status = 'sending' AND ${underCap} ${place ? `AND ${place.sql}` : ''}
     RETURNING id`,
  ).bind(
    row.id,
    channel.id,
    to,
    cappedJson(kept.message, limits.renderedBytes),
    now,
    rule.retry_hours,
    countedOn,
    address,
    rule.transactional,
    ...(place?.values ?? []),
  )
  // In one transaction with the place it takes, so nobody else counts it as free.
  const [started] = await env.DB.batch<{ id: string }>([
    start,
    ...(pace ? takePlace(env, channel, pace, now) : []),
  ])
  if (started?.results.length !== 1) {
    // Over the cap it ends here. Else a place was missing, and it waits for one.
    const waits =
      pace &&
      (await env.DB.prepare(
        `SELECT 1 FROM deliveries WHERE id = ?1 AND ${underCap}`,
      )
        .bind(row.id, null, null, null, now, null, countedOn, address)
        .first())
    if (waits) {
      const inLine = await toLine(
        env,
        row.id,
        channel.id,
        rule.transactional,
        now,
      )
      return inLine === null ? skipStopped(writer) : undefined
    }
    return skip(writer, 'frequency_cap', medium, {
      channelId: channel.id,
      toAddress: to,
    })
  }

  // 3. One adapter call.
  const eventRow: EventRow = {
    event_id: event.event_id,
    name: event.name,
    user_id: event.user_id,
    occurred_at: new Date(event.occurred_at).toISOString(),
    received_at: new Date(event.received_at).toISOString(),
    properties,
  }
  const answer = await sendWithTimeout(adapter, {
    deliveryId: row.id,
    config,
    to,
    message: rendered.message,
    unsubscribeUrl,
    context: {
      product: { id: product.id, name: product.name },
      rule: { id: rule.id, name: rule.name },
      event: eventRow,
      user: { id: row.user_id, traits },
    },
  })

  // The provider may quote what it was sent, and its words are shown.
  const words = (text: string) =>
    sensitive.words(text, { properties, traits }) ??
    failures.wordsWithheld.sentence
  const result: SendResult = answer.ok
    ? answer
    : {
        ...answer,
        reason: words(answer.reason),
        detail: answer.detail && words(answer.detail),
      }

  // 4. The result, and a broken channel turned to `error`, together.
  const writes = [resultUpdate(env, row, rule.retry_hours, result, now)]
  if (!result.ok && result.channelBroken) {
    writes.push(
      env.DB.prepare(
        `UPDATE channels SET status = 'error', status_reason = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL`,
      ).bind(channel.id, result.reason, now),
    )
  }
  await env.DB.batch(writes)
  if (!result.ok && result.bounced && to !== null) {
    const bouncedTo = addressSpelling(adapter, to)
    if (bouncedTo !== null) {
      await bounceAddress(
        env,
        row.product_id,
        adapter,
        bouncedTo,
        { deliveryId: row.id, reason: result.detail ?? '', at: now },
        now,
      )
    }
  }
  // The person stopped these messages at the provider. Read from the answer
  // only where the provider's updates are read, so all stops come one way.
  if (!result.ok && result.optedOut && to !== null) {
    if (adapter.callback?.missing(config) === null) {
      await applyReplies(
        env,
        row.product_id,
        adapter,
        [
          {
            type: 'opt_out',
            source: 'provider',
            address: addressSpelling(adapter, to),
            providerMessageId: null,
            at: now,
          },
        ],
        now,
      )
    }
  }
}
