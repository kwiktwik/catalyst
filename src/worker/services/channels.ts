import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import {
  type ChannelAdapter,
  type Field,
  getChannel,
  listChannels as listKinds,
  type TemplateListProblem,
} from '../channels'
import { decryptString } from '../crypto'
import { getDb } from '../db/client'
import { channels } from '../db/schema'
import type { Bindings } from '../env'
import { failures } from '../explain'
import { isoTime } from '../http'
import { notFound, Refusal } from './refusal'

/**
 * Reading channels, for `/api` and `/mcp`; `channel-writes.ts` changes them. Nothing here names a kind: what a
 * kind needs and can do is read from the adapter the registry holds.
 */

export type ChannelRow = typeof channels.$inferSelect
export type Config = Record<string, unknown>

function kindJson(adapter: ChannelAdapter) {
  return {
    kind: adapter.kind,
    label: adapter.label,
    medium: adapter.medium,
    recipientTrait: adapter.recipientTrait,
    configFields: adapter.configFields,
    messageFields: adapter.messageFields,
    // Only on kinds that have them, so the screens know what to offer.
    ...(adapter.setup ? { setup: adapter.setup } : {}),
    ...(adapter.listTemplates ? { templates: true } : {}),
    ...(adapter.callback ? { callback: true } : {}),
    ...(adapter.saysNotNow ? { saysNotNow: true } : {}),
  }
}

/** Every registered kind with the fields its forms are drawn from. */
export function listChannelKinds() {
  return listKinds().map(kindJson)
}

export function parseConfig(raw: string): Config {
  const value: unknown = JSON.parse(raw)
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Config)
    : {}
}

/** `null` for a value that no longer opens (a lost `ENCRYPTION_KEY`), so one channel cannot fail a list. */
export async function openConfigOrNull(
  env: Bindings,
  row: ChannelRow,
): Promise<Config | null> {
  try {
    return parseConfig(
      await decryptString(env.ENCRYPTION_KEY, row.configEnc, row.id),
    )
  } catch {
    return null
  }
}

/** The last 4 characters of each stored secret, for the screen. Never the secret itself. */
function secretLast4(fields: Field[], config: Config | null) {
  const out: Record<string, string> = {}
  if (!config) return out
  for (const field of fields) {
    const value = config[field.key]
    if (field.type === 'secret' && typeof value === 'string' && value) {
      out[field.key] = value.slice(-4)
    }
  }
  return out
}

/** A channel without its settings: what an agent may read. */
export function channelSummary(row: ChannelRow) {
  return {
    id: row.id,
    kind: row.kind,
    kind_label: getChannel(row.kind)?.label ?? row.kind,
    name: row.name,
    status: row.status,
    status_reason: row.statusReason,
    /** At most so many messages in one minute, and in 24 hours; `null` for no such limit. */
    pace: { per_minute: row.pacePerMinute, per_day: row.pacePerDay },
  }
}

/** A channel with its settings, as a person sees it on the screens. */
export function channelJson(row: ChannelRow, config: Config | null) {
  return {
    ...channelSummary(row),
    config: parseConfig(row.configPublic),
    secret_last4: secretLast4(getChannel(row.kind)?.configFields ?? [], config),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
    /** Send it back with an edit, to be told when someone else was faster. */
    revision: row.revision,
  }
}

/** The stored config no longer opens: `ENCRYPTION_KEY` changed or was lost. Only typing every field again helps. */
export const configUnreadableMessage = failures.configUnreadable.sentence

export const configUnreadableProblem: TemplateListProblem = {
  title: "This channel's saved credentials can no longer be read.",
  next: ['Edit the channel and enter every field again, secrets included.'],
  action: 'edit_channel',
  detail: null,
}

/** The product's channel, or `null` when there is none with this id or it was removed. */
export async function findChannel(
  env: Bindings,
  productId: string,
  channelId: string,
): Promise<ChannelRow | null> {
  const [row] = await getDb(env)
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.id, channelId),
        eq(channels.productId, productId),
        isNull(channels.deletedAt),
      ),
    )
    .limit(1)
  return row ?? null
}

export const noChannel = 'There is no channel with this id.'

/** The adapter of a channel's kind, or a refusal when no file registers that kind any more. */
export function adapterOf(row: ChannelRow): ChannelAdapter {
  const adapter = getChannel(row.kind)
  if (!adapter) {
    throw new Refusal(
      409,
      'kind_unavailable',
      'This channel kind is no longer available. Remove the channel and connect another.',
    )
  }
  return adapter
}

/** The channel and its adapter, or a refusal. */
export async function openChannel(
  env: Bindings,
  productId: string,
  channelId: string,
) {
  const row = await findChannel(env, productId, channelId)
  if (!row) throw notFound(noChannel)
  return { row, adapter: adapterOf(row) }
}

/** The connected channels, oldest first, each with when a rule's message last went out through it. */
export async function listChannels(env: Bindings, productId: string) {
  return getDb(env)
    .select({
      channel: channels,
      lastSentAt: sql<number | null>`(
        SELECT max(d.sent_at) FROM deliveries d
        WHERE d.product_id = ${productId} AND d.channel_id = "channels"."id"
          AND d.sent_at IS NOT NULL
      )`,
    })
    .from(channels)
    .where(and(eq(channels.productId, productId), isNull(channels.deletedAt)))
    .orderBy(asc(channels.createdAt))
}

/**
 * The provider's templates, read now. When they cannot be read the list is
 * empty and `problem` says why and what to do.
 */
export async function listTemplates(
  env: Bindings,
  productId: string,
  channelId: string,
) {
  const { row, adapter } = await openChannel(env, productId, channelId)
  if (!adapter.listTemplates) throw notFound('This channel has no templates.')
  const config = await openConfigOrNull(env, row)
  const list = config
    ? await adapter.listTemplates(config)
    : { ok: false as const, problem: configUnreadableProblem }
  return list.ok
    ? {
        templates: list.templates,
        truncated: list.truncated,
        manage_url: list.manageUrl,
        problem: null,
      }
    : {
        templates: [],
        truncated: false,
        manage_url: null,
        problem: list.problem,
      }
}

/**
 * What to paste at the provider so it reports deliveries and replies
 * (`src/worker/callbacks.ts` receives them). The verify token is not in it:
 * only a person's screen adds that.
 */
export async function channelCallback(
  env: Bindings,
  productId: string,
  channelId: string,
) {
  const { row, adapter } = await openChannel(env, productId, channelId)
  if (!adapter.callback) throw notFound('This channel takes no updates.')
  if (!URL.canParse(env.PUBLIC_URL)) {
    throw new Refusal(
      500,
      'public_url_invalid',
      'The var PUBLIC_URL is not the address of this app, so there is no callback URL. Set it and deploy.',
    )
  }
  const config = await openConfigOrNull(env, row)
  return {
    url: new URL(`/v1/callbacks/${row.id}`, env.PUBLIC_URL).href,
    does: adapter.callback.does,
    /** Whether the provider wants the verify token. */
    uses_token: adapter.callback.usesToken,
    steps: adapter.callback.steps,
    if_silent: adapter.callback.ifSilent,
    missing: config
      ? adapter.callback.missing(config)
      : configUnreadableMessage,
    last_received_at: isoTime(row.lastCallbackAt),
  }
}
