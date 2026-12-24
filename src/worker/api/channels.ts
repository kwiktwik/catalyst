import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  type ChannelAdapter,
  type Field,
  getChannel,
  listChannels,
  messagesName,
  type SendResult,
  type TemplateListProblem,
} from '../channels'
import { callbackToken, decryptString, encryptString } from '../crypto'
import { getDb } from '../db/client'
import { channels, products } from '../db/schema'
import { failures } from '../explain'
import { type AppEnv, apiError, isoTime, jsonBody } from '../http'
import { limits } from '../limits'
import { unsubscribedAt } from '../suppressions'
import { unsubscribeUrlFor } from '../unsubscribe/token'
import { ownProduct } from './own-product'

/**
 * `/api/channel-kinds` and `/api/products/:id/channels…`. Nothing here names a
 * kind: every form, check and send goes through the adapter the registry holds.
 */

type ChannelRow = typeof channels.$inferSelect
type Config = Record<string, unknown>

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
  }
}

function parseObject(raw: string): Config {
  const value: unknown = JSON.parse(raw)
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Config)
    : {}
}

/** The fields that are not `secret`: what `config_public` holds and `/api` may return. */
function publicPart(fields: Field[], config: Config): Config {
  const out: Config = {}
  for (const field of fields) {
    if (field.type !== 'secret' && config[field.key] !== undefined) {
      out[field.key] = config[field.key]
    }
  }
  return out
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

function channelJson(row: ChannelRow, config: Config | null) {
  const adapter = getChannel(row.kind)
  return {
    id: row.id,
    kind: row.kind,
    kind_label: adapter?.label ?? row.kind,
    name: row.name,
    status: row.status,
    status_reason: row.statusReason,
    config: parseObject(row.configPublic),
    secret_last4: secretLast4(adapter?.configFields ?? [], config),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
  }
}

async function openConfig(
  c: Context<AppEnv>,
  row: ChannelRow,
): Promise<Config> {
  return parseObject(
    await decryptString(c.env.ENCRYPTION_KEY, row.configEnc, row.id),
  )
}

/** For lists: a value that no longer opens (a lost `ENCRYPTION_KEY`) shows no hint instead of failing the list. */
export async function openConfigOrNull(
  c: Context<AppEnv>,
  row: ChannelRow,
): Promise<Config | null> {
  try {
    return await openConfig(c, row)
  } catch {
    return null
  }
}

type Checked =
  { ok: true; values: Config } | { ok: false; key: string; message: string }

function isEmpty(value: unknown): boolean {
  return (
    value == null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

/**
 * Checks values against an adapter's declared fields and keeps only those keys.
 * With `stored`, an empty `secret` field keeps the stored value.
 * A templated list is read by position, so a blank inside it stays.
 */
export function checkFields(
  fields: Field[],
  input: Config,
  stored: Config | null,
): Checked {
  const values: Config = {}
  const max = limits.channelFieldChars
  for (const field of fields) {
    const raw = input[field.key]
    if (isEmpty(raw)) {
      const kept = stored?.[field.key]
      if (field.type === 'secret' && typeof kept === 'string' && kept) {
        values[field.key] = kept
        continue
      }
      if (field.required) {
        return { ok: false, key: field.key, message: `Enter ${field.label}.` }
      }
      continue
    }
    if (field.type === 'list') {
      const items = Array.isArray(raw) ? raw : null
      if (!items?.every((item) => typeof item === 'string')) {
        return {
          ok: false,
          key: field.key,
          message: `${field.label} must be a list of text values.`,
        }
      }
      const trimmed = items.map((item) => item.trim())
      const list = field.templated ? trimmed : trimmed.filter(Boolean)
      while (list.at(-1) === '') list.pop()
      if (list.length > limits.channelListItems) {
        return {
          ok: false,
          key: field.key,
          message: `${field.label} takes at most ${limits.channelListItems} values.`,
        }
      }
      if (list.some((item) => item.length > max)) {
        return {
          ok: false,
          key: field.key,
          message: `Each value of ${field.label} must be at most ${max} characters.`,
        }
      }
      if (field.required && list.length === 0) {
        return { ok: false, key: field.key, message: `Enter ${field.label}.` }
      }
      values[field.key] = list
      continue
    }
    if (typeof raw !== 'string') {
      return {
        ok: false,
        key: field.key,
        message: `${field.label} must be text.`,
      }
    }
    // A secret is kept exactly as typed; other text is trimmed.
    const value = field.type === 'secret' ? raw : raw.trim()
    if (value.length > max) {
      return {
        ok: false,
        key: field.key,
        message: `${field.label} must be at most ${max} characters.`,
      }
    }
    if (
      field.type === 'select' &&
      !field.options?.some((option) => option.value === value)
    ) {
      return {
        ok: false,
        key: field.key,
        message: `Choose one of the options for ${field.label}.`,
      }
    }
    values[field.key] = value
  }
  return { ok: true, values }
}

function fieldError(
  c: Context<AppEnv>,
  group: 'config' | 'message',
  checked: Extract<Checked, { ok: false }>,
) {
  return apiError(c, 400, `invalid_${group}.${checked.key}`, checked.message)
}

function verifyFailed(c: Context<AppEnv>, reason: string) {
  return apiError(c, 422, 'verify_failed', reason)
}

function channelNotFound(c: Context<AppEnv>) {
  return apiError(c, 404, 'not_found', 'There is no channel with this id.')
}

function kindUnavailable(c: Context<AppEnv>) {
  return apiError(
    c,
    409,
    'kind_unavailable',
    'This channel kind is no longer available. Remove the channel and connect another.',
  )
}

/** The stored config no longer opens: `ENCRYPTION_KEY` changed or was lost. Only typing every field again helps. */
const configUnreadableMessage = failures.configUnreadable.sentence

export const configUnreadableProblem: TemplateListProblem = {
  title: "This channel's saved credentials can no longer be read.",
  next: ['Edit the channel and enter every field again, secrets included.'],
  action: 'edit_channel',
  detail: null,
}

const channelLimitMessage = `A product can have ${limits.channelsPerProduct} channels. Remove one before you connect another.`

const name = z
  .string({ error: 'Enter a name.' })
  .trim()
  .min(limits.channelName.min, { error: 'Enter a name.' })
  .max(limits.channelName.max, {
    error: `Use a name of at most ${limits.channelName.max} characters.`,
  })

const values = z.record(z.string(), z.unknown(), {
  error: 'Send the fields as a JSON object.',
})

const createBody = z.object({
  kind: z.string({ error: 'Choose a channel kind.' }),
  name,
  config: values,
})

const editBody = z.object({
  name: name.optional(),
  config: values.optional(),
})

const testBody = z.object({
  to: z.string().trim().max(limits.channelFieldChars).optional(),
  message: values,
})

/** What a failed or throwing adapter call becomes, so one bad adapter cannot break the route. */
function unexpectedResult(error: unknown): SendResult {
  return {
    ok: false,
    retryable: true,
    reason: 'The channel failed with an unexpected error.',
    detail: error instanceof Error ? error.message : undefined,
  }
}

/** The adapter's `verify`; a throw becomes a refusal with a plain sentence. */
async function verify(
  adapter: ChannelAdapter,
  config: Config,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    return await adapter.verify(config)
  } catch {
    return {
      ok: false,
      reason:
        'The channel could not be checked because of an unexpected error.',
    }
  }
}

async function findChannel(c: Context<AppEnv>, channelId: string) {
  const [row] = await getDb(c.env)
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.id, channelId),
        eq(channels.productId, c.var.productId),
        isNull(channels.deletedAt),
      ),
    )
    .limit(1)
  return row ?? null
}

async function activeChannelCount(c: Context<AppEnv>): Promise<number> {
  const [row] = await getDb(c.env)
    .select({ count: sql<number>`count(*)` })
    .from(channels)
    .where(
      and(eq(channels.productId, c.var.productId), isNull(channels.deletedAt)),
    )
  return row?.count ?? 0
}

export const channelKindRoutes = new Hono<AppEnv>()
  /** Every registered kind with the fields its forms are drawn from. */
  .get('/', (c) => c.json({ kinds: listChannels().map(kindJson) }))

export const channelRoutes = new Hono<AppEnv>()
  .get('/channels', ownProduct, async (c) => {
    const rows = await getDb(c.env)
      .select({
        channel: channels,
        lastSentAt: sql<number | null>`(
          SELECT max(d.sent_at) FROM deliveries d
          WHERE d.product_id = ${c.var.productId} AND d.channel_id = "channels"."id"
            AND d.sent_at IS NOT NULL
        )`,
      })
      .from(channels)
      .where(
        and(
          eq(channels.productId, c.var.productId),
          isNull(channels.deletedAt),
        ),
      )
      .orderBy(asc(channels.createdAt))
    const list = await Promise.all(
      rows.map(async ({ channel, lastSentAt }) => ({
        ...channelJson(channel, await openConfigOrNull(c, channel)),
        /** `null`: no message of a rule went out through it yet. */
        last_sent_at: isoTime(lastSentAt),
      })),
    )
    return c.json({ channels: list })
  })
  /** Checks the config against the kind's fields, then the adapter's `verify`. A failed verify saves nothing. */
  .post('/channels', ownProduct, jsonBody(createBody), async (c) => {
    const body = c.req.valid('json')
    const adapter = getChannel(body.kind)
    if (!adapter) {
      return apiError(
        c,
        400,
        'invalid_kind',
        'There is no channel kind with this name.',
      )
    }
    const checked = checkFields(adapter.configFields, body.config, null)
    if (!checked.ok) return fieldError(c, 'config', checked)
    // Checked before verify so a full product does not ping the URL.
    if ((await activeChannelCount(c)) >= limits.channelsPerProduct) {
      return apiError(c, 409, 'channel_limit', channelLimitMessage)
    }
    const verified = await verify(adapter, checked.values)
    if (!verified.ok) return verifyFailed(c, verified.reason)

    const now = Date.now()
    const row: ChannelRow = {
      id: `ch_${crypto.randomUUID()}`,
      productId: c.var.productId,
      kind: adapter.kind,
      name: body.name,
      configPublic: JSON.stringify(
        publicPart(adapter.configFields, checked.values),
      ),
      configEnc: '',
      status: 'ok',
      statusReason: null,
      lastCallbackAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    row.configEnc = await encryptString(
      c.env.ENCRYPTION_KEY,
      JSON.stringify(checked.values),
      row.id,
    )
    // One statement, so two connects at once cannot pass the limit together.
    const result = await getDb(c.env).run(sql`
      INSERT INTO channels (id, product_id, kind, name, config_public, config_enc, status, status_reason, created_at, updated_at, deleted_at)
      SELECT ${row.id}, ${row.productId}, ${row.kind}, ${row.name}, ${row.configPublic}, ${row.configEnc}, 'ok', NULL, ${row.createdAt}, ${row.updatedAt}, NULL
      WHERE (
        SELECT count(*) FROM channels
        WHERE product_id = ${row.productId} AND deleted_at IS NULL
      ) < ${limits.channelsPerProduct}
    `)
    if (result.meta.changes === 0) {
      return apiError(c, 409, 'channel_limit', channelLimitMessage)
    }
    return c.json({ channel: channelJson(row, checked.values) }, 201)
  })
  /**
   * Rename, edit, or both. A new config is checked and verified like a connect;
   * a `secret` field left empty keeps the stored value. A passing verify sets `ok`.
   */
  .patch('/channels/:channelId', ownProduct, jsonBody(editBody), async (c) => {
    const body = c.req.valid('json')
    const row = await findChannel(c, c.req.param('channelId'))
    if (!row) return channelNotFound(c)
    const now = Date.now()
    const next: ChannelRow = { ...row, updatedAt: now }
    if (body.name !== undefined) next.name = body.name
    let config: Config | null = null
    if (body.config !== undefined) {
      const adapter = getChannel(row.kind)
      if (!adapter) return kindUnavailable(c)
      // A config that no longer opens keeps nothing: every field must be typed again.
      const stored = await openConfigOrNull(c, row)
      const checked = checkFields(adapter.configFields, body.config, stored)
      if (!checked.ok) return fieldError(c, 'config', checked)
      const verified = await verify(adapter, checked.values)
      if (!verified.ok) return verifyFailed(c, verified.reason)
      config = checked.values
      next.configPublic = JSON.stringify(
        publicPart(adapter.configFields, config),
      )
      next.configEnc = await encryptString(
        c.env.ENCRYPTION_KEY,
        JSON.stringify(config),
        row.id,
      )
      next.status = 'ok'
      next.statusReason = null
    }
    const [saved] = await getDb(c.env)
      .update(channels)
      .set({
        name: next.name,
        configPublic: next.configPublic,
        configEnc: next.configEnc,
        status: next.status,
        statusReason: next.statusReason,
        updatedAt: next.updatedAt,
      })
      .where(and(eq(channels.id, row.id), isNull(channels.deletedAt)))
      .returning()
    if (!saved) return channelNotFound(c)
    return c.json({
      channel: channelJson(saved, config ?? (await openConfigOrNull(c, saved))),
    })
  })
  /** Sets `deleted_at`; the channel leaves the list. */
  .delete('/channels/:channelId', ownProduct, async (c) => {
    const row = await findChannel(c, c.req.param('channelId'))
    if (!row) return channelNotFound(c)
    const now = Date.now()
    await getDb(c.env)
      .update(channels)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(channels.id, row.id))
    return c.json({ ok: true })
  })
  /**
   * The provider's templates, read now. When they cannot be read the list is
   * empty and `problem` says why and what to do, which the screens show as it is.
   */
  .get('/channels/:channelId/templates', ownProduct, async (c) => {
    const row = await findChannel(c, c.req.param('channelId'))
    if (!row) return channelNotFound(c)
    const adapter = getChannel(row.kind)
    if (!adapter) return kindUnavailable(c)
    if (!adapter.listTemplates) {
      return apiError(c, 404, 'not_found', 'This channel has no templates.')
    }
    const config = await openConfigOrNull(c, row)
    const list = config
      ? await adapter.listTemplates(config)
      : { ok: false as const, problem: configUnreadableProblem }
    return c.json(
      list.ok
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
          },
    )
  })
  /** What to paste at the provider so it reports deliveries and replies (`src/worker/callbacks.ts` receives them). */
  .get('/channels/:channelId/callback', ownProduct, async (c) => {
    const row = await findChannel(c, c.req.param('channelId'))
    if (!row) return channelNotFound(c)
    const adapter = getChannel(row.kind)
    if (!adapter) return kindUnavailable(c)
    if (!adapter.callback) {
      return apiError(c, 404, 'not_found', 'This channel takes no updates.')
    }
    if (!URL.canParse(c.env.PUBLIC_URL)) {
      return apiError(
        c,
        500,
        'public_url_invalid',
        'The var PUBLIC_URL is not the address of this app, so there is no callback URL. Set it and deploy.',
      )
    }
    const config = await openConfigOrNull(c, row)
    return c.json({
      url: new URL(`/v1/callbacks/${row.id}`, c.env.PUBLIC_URL).href,
      token: await callbackToken(c.env.ENCRYPTION_KEY, row.id),
      steps: adapter.callback.steps,
      if_silent: adapter.callback.ifSilent,
      missing: config
        ? adapter.callback.missing(config)
        : configUnreadableMessage,
      last_received_at: isoTime(row.lastCallbackAt),
    })
  })
  /**
   * Calls the adapter's `send` once with a sample event and user, and records
   * no delivery. An address of a person who unsubscribed is refused. `channelBroken` sets the channel to `error`; a success sets it to `ok`.
   */
  .post(
    '/channels/:channelId/test',
    ownProduct,
    jsonBody(testBody),
    async (c) => {
      const body = c.req.valid('json')
      const row = await findChannel(c, c.req.param('channelId'))
      if (!row) return channelNotFound(c)
      const adapter = getChannel(row.kind)
      if (!adapter) return kindUnavailable(c)
      const checked = checkFields(adapter.messageFields, body.message, null)
      if (!checked.ok) return fieldError(c, 'message', checked)
      const to = adapter.recipientTrait ? body.to || null : null
      if (adapter.recipientTrait && !to) {
        return apiError(
          c,
          400,
          'invalid_to',
          `Enter the ${adapter.recipientTrait} to send the test to.`,
        )
      }
      // Read before every send, a test included.
      const unsubscribed = to
        ? await unsubscribedAt(c.env, c.var.productId, adapter, to)
        : null
      if (unsubscribed !== null) {
        return apiError(
          c,
          409,
          'unsubscribed',
          `Not sent: this ${adapter.recipientTrait} belongs to ${unsubscribed}, who unsubscribed from ${messagesName(adapter.medium)}. Use another one.`,
        )
      }
      const [product] = await getDb(c.env)
        .select({ id: products.id, name: products.name })
        .from(products)
        .where(eq(products.id, c.var.productId))
      const config = await openConfigOrNull(c, row)
      if (!config) {
        // Shown on the list with Reconnect, like a broken channel. Nothing is sent.
        await getDb(c.env)
          .update(channels)
          .set({
            status: 'error',
            statusReason: configUnreadableMessage,
            updatedAt: Date.now(),
          })
          .where(and(eq(channels.id, row.id), isNull(channels.deletedAt)))
        return apiError(c, 409, 'config_unreadable', configUnreadableMessage)
      }

      const now = Date.now()
      const at = new Date(now).toISOString()
      const userId = 'catalyst_test_user'
      const traits: Config =
        adapter.recipientTrait && to ? { [adapter.recipientTrait]: to } : {}
      const result = await adapter
        .send({
          deliveryId: `test_${crypto.randomUUID()}`,
          config,
          to,
          message: checked.values,
          // The test user's own link, so a test message looks like a real one.
          unsubscribeUrl: adapter.recipientTrait
            ? await unsubscribeUrlFor(c.env, {
                productId: c.var.productId,
                medium: adapter.medium,
                userId,
              })
            : null,
          context: {
            product: {
              id: c.var.productId,
              name: product?.name ?? '',
            },
            rule: { id: 'rule_test', name: 'Test send' },
            event: {
              event_id: `test:${crypto.randomUUID()}`,
              name: 'catalyst_test',
              user_id: userId,
              occurred_at: at,
              received_at: at,
              properties: {},
            },
            user: { id: userId, traits },
          },
        })
        .catch(unexpectedResult)

      let saved = row
      const status = result.ok
        ? { status: 'ok' as const, statusReason: null }
        : result.channelBroken
          ? { status: 'error' as const, statusReason: result.reason }
          : null
      if (status) {
        const [updated] = await getDb(c.env)
          .update(channels)
          .set({ ...status, updatedAt: now })
          .where(and(eq(channels.id, row.id), isNull(channels.deletedAt)))
          .returning()
        if (updated) saved = updated
      }
      return c.json({ result, channel: channelJson(saved, config) })
    },
  )
