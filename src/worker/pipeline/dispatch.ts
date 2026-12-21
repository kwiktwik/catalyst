import {
  type ChannelAdapter,
  type EventRow,
  getChannel,
  type SendResult,
} from '../channels'
import { decryptString } from '../crypto'
import type { Bindings } from '../env'
import { limits } from '../limits'
import type { TemplateValues } from '../template'
import { cappedJson, renderMessage } from './message'

/**
 * The sends consumer for one delivery (PRD section 6, `dispatch`): claim it,
 * check it, render it, call the adapter once, write the result.
 *
 * Stage 9 tries once: a retryable failure also ends as `failed`. Stage 11
 * turns it into a retry in `resultUpdate`, the one place that decides.
 * Stage 11 also adds the `unless_event_happened` check and stage 15 the
 * `unsubscribed` check, where `checks` says so.
 */

/** The skip reasons this stage writes. The Activity screen has a sentence for each (docs/RULES.md). */
export type SkipReason =
  'rule_off' | 'channel_removed' | 'no_address' | 'missing_variable'

type DeliveryRow = {
  id: string
  product_id: string
  rule_id: string
  event_id: string
  user_id: string
  channel_id: string
  attempts: number
}

type RuleRow = {
  id: string
  name: string
  channel_id: string
  message: string
  enabled: number
  deleted_at: number | null
}

type ChannelRow = {
  id: string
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

/** The address in `traits[recipientTrait]`: a non-empty string, or a number written out. */
function addressOf(
  traits: Record<string, unknown>,
  trait: string,
): string | null {
  const value = traits[trait]
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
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

const configUnreadable =
  "This channel's saved credentials can no longer be read: ENCRYPTION_KEY changed. Reconnect it and enter every field again, secrets included."

/**
 * The adapter's answer as one `UPDATE`. The one branch stage 11 changes:
 * a retryable failure with attempts left becomes `scheduled` with the next
 * `due_at` from `limits.retryDelaysMs` instead of `failed`.
 */
function resultUpdate(
  env: Bindings,
  row: DeliveryRow,
  result: SendResult,
  now: number,
): D1PreparedStatement {
  if (result.ok) {
    return env.DB.prepare(
      `UPDATE deliveries SET status = 'sent', reason = NULL, last_error = NULL, lease_until = NULL,
         provider_message_id = ?2, sent_at = ?3, updated_at = ?3
       WHERE id = ?1 AND status = 'sending'`,
    ).bind(row.id, result.providerMessageId, now)
  }
  return env.DB.prepare(
    `UPDATE deliveries SET status = 'failed', reason = ?2, last_error = ?3, lease_until = NULL, updated_at = ?4
     WHERE id = ?1 AND status = 'sending'`,
  ).bind(row.id, result.reason, result.detail ?? null, now)
}

export async function dispatch(
  env: Bindings,
  id: string,
  now: number,
): Promise<void> {
  // 1. Claim: only a `queued` row, and only one consumer gets it.
  const row = await env.DB.prepare(
    `UPDATE deliveries SET status = 'sending', attempts = attempts + 1, lease_until = ?2, updated_at = ?3
     WHERE id = ?1 AND status = 'queued'
     RETURNING id, product_id, rule_id, event_id, user_id, channel_id, attempts`,
  )
    .bind(id, now + limits.leaseSendingMs, now)
    .first<DeliveryRow>()
  if (!row) return
  const writer: Writer = { env, row, now }

  // 2. Checks, in order, on the state at this moment.
  const rule = await env.DB.prepare(
    `SELECT id, name, channel_id, message, enabled, deleted_at FROM rules WHERE id = ?1 AND product_id = ?2`,
  )
    .bind(row.rule_id, row.product_id)
    .first<RuleRow>()
  if (!rule || rule.deleted_at !== null || rule.enabled !== 1) {
    return skip(writer, 'rule_off', null)
  }

  // The rule's channel now, not when the event arrived.
  const channel = await env.DB.prepare(
    `SELECT id, kind, config_enc FROM channels WHERE id = ?1 AND product_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(rule.channel_id, row.product_id)
    .first<ChannelRow>()
  const adapter = channel ? getChannel(channel.kind) : null
  if (!channel || !adapter) {
    return skip(writer, 'channel_removed', null, { channelId: rule.channel_id })
  }

  // Stage 11: `unless_event_happened` goes here.

  const [event, profile, product] = await Promise.all([
    env.DB.prepare(
      `SELECT event_id, name, user_id, occurred_at, received_at, properties FROM events WHERE product_id = ?1 AND event_id = ?2`,
    )
      .bind(row.product_id, row.event_id)
      .first<StoredEvent>(),
    env.DB.prepare(
      'SELECT traits FROM profiles WHERE product_id = ?1 AND user_id = ?2',
    )
      .bind(row.product_id, row.user_id)
      .first<{ traits: string }>(),
    env.DB.prepare('SELECT id, name FROM products WHERE id = ?1')
      .bind(row.product_id)
      .first<{ id: string; name: string }>(),
  ])
  if (!event || !product) {
    return fail(
      writer,
      'The event or product behind this delivery no longer exists.',
      null,
      channel.id,
    )
  }
  const traits = parseObject(profile?.traits)

  let to: string | null = null
  if (adapter.recipientTrait) {
    to = addressOf(traits, adapter.recipientTrait)
    if (to === null) {
      return skip(writer, 'no_address', adapter.recipientTrait, {
        channelId: channel.id,
      })
    }
  }

  // Stage 15: `unsubscribed` goes here.

  const properties = parseObject(event.properties)
  const values: TemplateValues = {
    event: { name: event.name, properties },
    user: { id: row.user_id, traits },
    product: { name: product.name },
    unsubscribe_url: null,
  }
  let rendered: ReturnType<typeof renderMessage>
  try {
    rendered = renderMessage(
      adapter.messageFields,
      parseObject(rule.message),
      values,
    )
  } catch (error) {
    return fail(
      writer,
      "The rule's message has a template that does not parse. Edit the rule and save it again.",
      error instanceof Error ? error.message : null,
      channel.id,
    )
  }
  if (!rendered.ok) {
    return skip(writer, 'missing_variable', rendered.missing, {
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
    await env.DB.prepare(
      `UPDATE channels SET status = 'error', status_reason = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL`,
    )
      .bind(channel.id, configUnreadable, now)
      .run()
    return fail(writer, configUnreadable, null, channel.id)
  }

  // Stored before the call, so a crash mid-send still shows what was being sent.
  await env.DB.prepare(
    `UPDATE deliveries SET channel_id = ?2, to_address = ?3, rendered = ?4, updated_at = ?5
     WHERE id = ?1 AND status = 'sending'`,
  )
    .bind(
      row.id,
      channel.id,
      to,
      cappedJson(rendered.message, limits.renderedBytes),
      now,
    )
    .run()

  // 3. One adapter call.
  const eventRow: EventRow = {
    event_id: event.event_id,
    name: event.name,
    user_id: event.user_id,
    occurred_at: new Date(event.occurred_at).toISOString(),
    received_at: new Date(event.received_at).toISOString(),
    properties,
  }
  const result = await sendWithTimeout(adapter, {
    deliveryId: row.id,
    config,
    to,
    message: rendered.message,
    unsubscribeUrl: null,
    context: {
      product: { id: product.id, name: product.name },
      rule: { id: rule.id, name: rule.name },
      event: eventRow,
      user: { id: row.user_id, traits },
    },
  })

  // 4. The result, and a broken channel turned to `error`, together.
  const writes = [resultUpdate(env, row, result, now)]
  if (!result.ok && result.channelBroken) {
    writes.push(
      env.DB.prepare(
        `UPDATE channels SET status = 'error', status_reason = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL`,
      ).bind(channel.id, result.reason, now),
    )
  }
  await env.DB.batch(writes)
}
