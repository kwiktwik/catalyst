import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { isBounced } from '../bounces'
import {
  type ChannelAdapter,
  type Field,
  getChannel,
  messagesName,
  type SendResult,
} from '../channels'
import { encryptString } from '../crypto'
import { getDb } from '../db/client'
import { channels, products } from '../db/schema'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { countTheDay } from '../pipeline/pace'
import { previewOn } from '../preview'
import { stopsMessage, unsubscribedAt } from '../suppressions'
import { unsubscribeUrlFor } from '../unsubscribe/token'
import {
  type Actor,
  changedRefusal,
  recordChange,
  revisionField,
} from './changes'
import { checkFields } from './channel-fields'
import {
  adapterOf,
  type ChannelRow,
  type Config,
  channelJson,
  configUnreadableMessage,
  findChannel,
  noChannel,
  openChannel,
  openConfigOrNull,
} from './channels'
import { invalid, notFound, Refusal } from './refusal'

/**
 * Connecting, editing, testing and removing channels, for `/api` and `/mcp`.
 * Every check and send goes through the adapter the registry holds; nothing
 * here names a kind.
 */

const nameField = z
  .string({ error: 'Enter a name.' })
  .trim()
  .min(limits.channelName.min, { error: 'Enter a name.' })
  .max(limits.channelName.max, {
    error: `Use a name of at most ${limits.channelName.max} characters.`,
  })

const valuesField = z.record(z.string(), z.unknown(), {
  error: 'Send the fields as a JSON object.',
})

export const newChannelBody = z.object({
  kind: z.string({ error: 'Choose a channel kind.' }),
  name: nameField,
  config: valuesField,
})

const paceField = (
  what: string,
  { min, max }: { min: number; max: number },
) => {
  const error = `Enter the messages ${what} as a whole number from ${min} to ${max}, or leave it empty.`
  return z
    .number({ error })
    .int({ error })
    .min(min, { error })
    .max(max, { error })
    .nullable()
}

export const channelEditBody = z.object({
  name: nameField.optional(),
  config: valuesField.optional(),
  /** Both limits, `null` for none (`pipeline/pace.ts`). Left out, the pace stays. */
  pace: z
    .object({
      per_minute: paceField('in a minute', limits.pace.perMinute),
      per_day: paceField('in 24 hours', limits.pace.perDay),
    })
    .optional(),
  /** The one the edit was made from. Without it the edit is saved whatever happened since. */
  revision: revisionField,
})

export const channelTestBody = z.object({
  to: z.string().trim().max(limits.channelFieldChars).optional(),
  message: valuesField,
})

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

/** The adapter's `verify`, or `422 verify_failed` with its sentence; a throw gets a plain one. */
async function verify(adapter: ChannelAdapter, config: Config): Promise<void> {
  let result: Awaited<ReturnType<ChannelAdapter['verify']>>
  try {
    result = await adapter.verify(config)
  } catch {
    result = {
      ok: false,
      reason:
        'The channel could not be checked because of an unexpected error.',
    }
  }
  if (!result.ok) throw new Refusal(422, 'verify_failed', result.reason)
}

/** The three columns a config is stored in. */
async function storedConfig(
  env: Bindings,
  adapter: ChannelAdapter,
  config: Config,
  channelId: string,
) {
  return {
    configPublic: JSON.stringify(publicPart(adapter.configFields, config)),
    configEnc: await encryptString(
      env.ENCRYPTION_KEY,
      JSON.stringify(config),
      channelId,
    ),
  }
}

function channelLimit(): Refusal {
  return new Refusal(
    409,
    'channel_limit',
    `A product can have ${limits.channelsPerProduct} channels. Remove one before you connect another.`,
  )
}

async function activeChannelCount(
  env: Bindings,
  productId: string,
): Promise<number> {
  const [row] = await getDb(env)
    .select({ count: sql<number>`count(*)` })
    .from(channels)
    .where(and(eq(channels.productId, productId), isNull(channels.deletedAt)))
  return row?.count ?? 0
}

/** Checks the config against the kind's fields, then the adapter's `verify`. A failed verify saves nothing. */
export async function connectChannel(
  env: Bindings,
  productId: string,
  actor: Actor,
  body: z.output<typeof newChannelBody>,
) {
  const adapter = getChannel(body.kind)
  if (!adapter) {
    throw invalid('kind', 'There is no channel kind with this name.')
  }
  const config = checkFields('config', adapter.configFields, body.config, null)
  // Checked before verify so a full product does not ping the URL.
  if ((await activeChannelCount(env, productId)) >= limits.channelsPerProduct) {
    throw channelLimit()
  }
  await verify(adapter, config)

  const now = Date.now()
  const id = `ch_${crypto.randomUUID()}`
  const row: ChannelRow = {
    id,
    productId,
    kind: adapter.kind,
    name: body.name,
    ...(await storedConfig(env, adapter, config, id)),
    status: 'ok',
    statusReason: null,
    lastCallbackAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    revision: 1,
    pacePerMinute: null,
    pacePerDay: null,
  }
  // One statement, so two connects at once cannot pass the limit together.
  // Every column, in the order of the schema.
  const insert = getDb(env)
    .insert(channels)
    .select(sql`
      SELECT ${id}, ${productId}, ${row.kind}, ${row.name}, ${row.configPublic},
        ${row.configEnc}, 'ok', NULL, NULL, ${now}, ${now}, NULL, ${row.revision}, NULL, NULL
      WHERE (
        SELECT count(*) FROM channels
        WHERE product_id = ${productId} AND deleted_at IS NULL
      ) < ${limits.channelsPerProduct}`)
  const [inserted] = await getDb(env).batch([
    insert,
    recordChange(env, {
      productId,
      actor,
      action: 'created',
      target: 'channel',
      targetId: id,
      details: { name: row.name },
      now,
    }),
  ])
  if (inserted.meta.changes === 0) throw channelLimit()
  return channelJson(row, config)
}

export async function requireChannel(
  env: Bindings,
  productId: string,
  channelId: string,
): Promise<ChannelRow> {
  const row = await findChannel(env, productId, channelId)
  if (!row) throw notFound(noChannel)
  return row
}

/**
 * Rename, edit, or both. A new config is checked and verified like a connect;
 * a `secret` field left empty keeps the stored value. A passing verify sets `ok`.
 */
export async function updateChannel(
  env: Bindings,
  productId: string,
  actor: Actor,
  channelId: string,
  { revision, ...body }: z.output<typeof channelEditBody>,
) {
  const row = await requireChannel(env, productId, channelId)
  if (revision !== undefined && revision !== row.revision) {
    throw await changedRefusal(env, 'channel', row)
  }
  const now = Date.now()
  const next = {
    name: body.name ?? row.name,
    configPublic: row.configPublic,
    configEnc: row.configEnc,
    status: row.status,
    statusReason: row.statusReason,
    pacePerMinute: row.pacePerMinute,
    pacePerDay: row.pacePerDay,
    updatedAt: now,
  }
  const fields = next.name === row.name ? [] : ['name']
  if (body.pace !== undefined) {
    next.pacePerMinute = body.pace.per_minute
    next.pacePerDay = body.pace.per_day
    if (
      next.pacePerMinute !== row.pacePerMinute ||
      next.pacePerDay !== row.pacePerDay
    ) {
      // Taking a limit away is always possible.
      const sets =
        (next.pacePerMinute !== null &&
          next.pacePerMinute !== row.pacePerMinute) ||
        (next.pacePerDay !== null && next.pacePerDay !== row.pacePerDay)
      if (sets && !previewOn(env, 'channel_pace')) {
        throw invalid('pace', 'A pace cannot be set here yet.')
      }
      fields.push('pace')
    }
  }
  let config: Config | null = null
  if (body.config !== undefined) {
    const adapter = adapterOf(row)
    // A config that no longer opens keeps nothing: every field must be typed again.
    const stored = await openConfigOrNull(env, row)
    config = checkFields('config', adapter.configFields, body.config, stored)
    await verify(adapter, config)
    Object.assign(next, await storedConfig(env, adapter, config, row.id), {
      status: 'ok',
      statusReason: null,
    })
    // Both come from `checkFields`, so their keys are in the same order.
    if (JSON.stringify(config) !== JSON.stringify(stored)) {
      fields.push('settings')
    }
  }
  const db = getDb(env)
  const changed = fields.length > 0
  const update = db
    .update(channels)
    .set({
      ...next,
      // A save that changes nothing is no reason to refuse someone else's.
      ...(changed ? { revision: sql`${channels.revision} + 1` } : {}),
    })
    .where(
      and(
        eq(channels.id, row.id),
        isNull(channels.deletedAt),
        revision === undefined ? undefined : eq(channels.revision, revision),
      ),
    )
    .returning()
  const [[saved]] = changed
    ? await db.batch([
        update,
        recordChange(env, {
          productId,
          actor,
          action: 'edited',
          target: 'channel',
          targetId: row.id,
          details: { name: next.name, fields },
          now,
        }),
        ...(row.pacePerDay === null && next.pacePerDay !== null
          ? countTheDay(env, row, now)
          : []),
      ])
    : [await update]
  if (!saved) {
    // Removed meanwhile, or edited by someone faster.
    throw await changedRefusal(
      env,
      'channel',
      await requireChannel(env, productId, channelId),
    )
  }
  return channelJson(saved, config ?? (await openConfigOrNull(env, saved)))
}

/** Sets `deleted_at`; the channel leaves the list. */
export async function removeChannel(
  env: Bindings,
  productId: string,
  actor: Actor,
  channelId: string,
  revision?: number,
): Promise<void> {
  const row = await requireChannel(env, productId, channelId)
  const now = Date.now()
  const db = getDb(env)
  const [gone] = await db.batch([
    db
      .update(channels)
      .set({
        deletedAt: now,
        updatedAt: now,
        revision: sql`${channels.revision} + 1`,
      })
      .where(
        and(
          eq(channels.id, row.id),
          isNull(channels.deletedAt),
          revision === undefined ? undefined : eq(channels.revision, revision),
        ),
      )
      .returning({ id: channels.id }),
    recordChange(env, {
      productId,
      actor,
      action: 'deleted',
      target: 'channel',
      targetId: row.id,
      details: { name: row.name },
      now,
    }),
  ])
  if (gone.length > 0) return
  const left = await findChannel(env, productId, channelId)
  // Someone else removed it first: it is gone, as asked.
  if (left) throw await changedRefusal(env, 'channel', left)
}

/** What a throwing adapter call becomes, so one bad adapter cannot break the test. */
function unexpectedResult(error: unknown): SendResult {
  return {
    ok: false,
    retryable: true,
    reason: 'The channel failed with an unexpected error.',
    detail: error instanceof Error ? error.message : undefined,
  }
}

/** What a test send needs, checked, or the refusal. An address that bounced, or of a person who unsubscribed, is refused. It sends nothing. */
export async function checkTestSend(
  env: Bindings,
  productId: string,
  channelId: string,
  body: z.output<typeof channelTestBody>,
  transactional = false,
) {
  const { row, adapter } = await openChannel(env, productId, channelId)
  const message = checkFields(
    'message',
    adapter.messageFields,
    body.message,
    null,
  )
  const to = adapter.recipientTrait ? body.to || null : null
  if (adapter.recipientTrait && !to) {
    throw invalid(
      'to',
      `Enter the ${adapter.recipientTrait} to send the test to.`,
    )
  }
  // Both read before every send, a test included.
  if (await isBounced(env, productId, adapter, to)) {
    throw new Refusal(
      409,
      'address_bounced',
      `Not sent: this ${adapter.recipientTrait} bounced earlier, so nothing goes to it. Use another one, or allow it again on the page of a person who has it.`,
    )
  }
  const unsubscribed = to
    ? await unsubscribedAt(env, productId, adapter, to)
    : null
  if (
    unsubscribed !== null &&
    stopsMessage(env, unsubscribed.reach, transactional)
  ) {
    throw new Refusal(
      409,
      'unsubscribed',
      `Not sent: this ${adapter.recipientTrait} ${unsubscribed.userId === null ? 'was' : `belongs to ${unsubscribed.userId}, who`} unsubscribed from ${messagesName(adapter.medium)}. Use another one.`,
    )
  }
  return { row, adapter, message, to }
}

/** Whom a test message is written to, whoever's address it goes to. */
export const testUserId = 'catalyst_test_user'

/**
 * Calls the adapter's `send` once with a sample event and user, and records
 * no delivery. `channelBroken` sets the channel to `error`; a success sets it
 * to `ok`. That is what the provider said, not an edit, so the revision stays.
 */
export async function testChannel(
  env: Bindings,
  productId: string,
  channelId: string,
  body: z.output<typeof channelTestBody>,
  /** Of the channel as a person approved it. With another one now, nothing is sent. */
  revision?: number,
  /** It then has no unsubscribe link, and only an unsubscribe from everything refuses it. */
  transactional = false,
) {
  const { row, adapter, message, to } = await checkTestSend(
    env,
    productId,
    channelId,
    body,
    transactional,
  )
  // `row` is also what the message goes out with.
  if (revision !== undefined && row.revision !== revision) {
    throw await changedRefusal(env, 'channel', row)
  }
  const db = getDb(env)
  const setStatus = async (
    status: Pick<ChannelRow, 'status' | 'statusReason'>,
    now: number,
  ) => {
    const [updated] = await db
      .update(channels)
      .set({ ...status, updatedAt: now })
      .where(and(eq(channels.id, row.id), isNull(channels.deletedAt)))
      .returning()
    return updated ?? row
  }
  const [product] = await db
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(eq(products.id, productId))
  const config = await openConfigOrNull(env, row)
  if (!config) {
    // Shown on the list with Reconnect, like a broken channel. Nothing is sent.
    await setStatus(
      { status: 'error', statusReason: configUnreadableMessage },
      Date.now(),
    )
    throw new Refusal(409, 'config_unreadable', configUnreadableMessage)
  }

  const now = Date.now()
  const at = new Date(now).toISOString()
  const userId = testUserId
  const traits: Config =
    adapter.recipientTrait && to ? { [adapter.recipientTrait]: to } : {}
  const result = await adapter
    .send({
      deliveryId: `test_${crypto.randomUUID()}`,
      config,
      to,
      message,
      // The test user's own link, so a test message looks like a real one.
      unsubscribeUrl:
        adapter.recipientTrait && !transactional
          ? await unsubscribeUrlFor(env, {
              productId,
              medium: adapter.medium,
              userId,
            })
          : null,
      context: {
        product: { id: productId, name: product?.name ?? '' },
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
  if (result.ok)
    saved = await setStatus({ status: 'ok', statusReason: null }, now)
  else if (result.channelBroken) {
    saved = await setStatus(
      { status: 'error', statusReason: result.reason },
      now,
    )
  }
  return { result, channel: channelJson(saved, config) }
}
