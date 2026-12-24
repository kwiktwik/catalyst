import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z } from 'zod'
import { type ChannelAdapter, getChannel } from '../channels'
import {
  completeMessage,
  templateOf,
  templateProblem,
} from '../channels/templates'
import { getDb } from '../db/client'
import { channels, events, rules } from '../db/schema'
import { type AppEnv, apiError, isoTime, jsonBody } from '../http'
import { limits } from '../limits'
import {
  type Condition,
  conditionOps,
  conditionPath,
  storedConditions,
} from '../pipeline/match'
import { messageTemplateProblem } from '../pipeline/message'
import { fillMessage, parseObject, ruleReach, tryRule } from '../rule-check'
import {
  checkFields,
  configUnreadableProblem,
  openConfigOrNull,
} from './channels'
import { ownProduct } from './own-product'

/**
 * `/api/products/:id/rules…`. A rule is checked whole on save: an event name,
 * up to 10 conditions, a channel of this product, and a message with the
 * fields that channel's kind declares and templates that parse, a wait of
 * 0 to 30 days in seconds, and an optional "unless" event name. A rule that is
 * on is also checked against the provider's template, for a kind that lists them.
 */

type RuleRow = typeof rules.$inferSelect
type Json = Record<string, unknown>

function conditionsOf(raw: string): Condition[] {
  try {
    const parsed = storedConditions.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

function ruleJson(
  row: RuleRow,
  channel: { name: string; kind: string } | null,
) {
  return {
    id: row.id,
    name: row.name,
    event_name: row.eventName,
    conditions: conditionsOf(row.conditions),
    wait_seconds: row.waitSeconds,
    unless_event: row.unlessEvent,
    channel_id: row.channelId,
    /** `null` when the channel was removed. */
    channel: channel ? { name: channel.name, kind: channel.kind } : null,
    message: parseObject(row.message),
    enabled: row.enabled,
    /** When Test was last run on the rule as it is now; `null` after an edit. */
    tested_at: isoTime(row.testedAt),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
  }
}

const values = z.record(z.string(), z.unknown(), {
  error: 'Send the message as a JSON object.',
})

const createBody = z.object({
  name: z.string({ error: 'Enter a name.' }),
  event_name: z.string({ error: 'Enter the event that starts the rule.' }),
  conditions: z
    .array(z.unknown(), { error: 'Send the conditions as a list.' })
    .default([]),
  wait_seconds: z.unknown().default(0),
  unless_event: z.unknown().default(null),
  channel_id: z.string({ error: 'Choose a channel.' }),
  message: values.default({}),
  enabled: z.boolean({ error: 'Send enabled as true or false.' }).default(true),
})

const editBody = z.object({
  name: z.string({ error: 'Enter a name.' }).optional(),
  event_name: z
    .string({ error: 'Enter the event that starts the rule.' })
    .optional(),
  conditions: z
    .array(z.unknown(), { error: 'Send the conditions as a list.' })
    .optional(),
  wait_seconds: z.unknown().optional(),
  unless_event: z.unknown().optional(),
  channel_id: z.string({ error: 'Choose a channel.' }).optional(),
  message: values.optional(),
  enabled: z.boolean({ error: 'Send enabled as true or false.' }).optional(),
})

const testBody = z.object({
  event_id: z.string({ error: 'Choose an event.' }).max(limits.eventId.max),
})

const previewBody = z.object({
  event_name: z.string({ error: 'Enter the event that starts the rule.' }),
  channel_id: z.string({ error: 'Choose a channel.' }),
  message: values,
})

type Problem = { code: string; message: string }

const numericOps = new Set(['gt', 'gte', 'lt', 'lte'])
const valueless = new Set(['exists', 'not_exists'])

/** One condition from the request, checked, or the sentence for `invalid_conditions.<index>`. */
function checkCondition(
  raw: unknown,
  index: number,
): { ok: true; condition: Condition } | { ok: false; problem: Problem } {
  const label = `Condition ${index + 1}`
  const problem = (message: string) => ({
    ok: false as const,
    problem: {
      code: `invalid_conditions.${index}`,
      message: `${label}: ${message}`,
    },
  })
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return problem('send it as { path, op, value }.')
  }
  const { path, op, value } = raw as Json
  if (typeof path !== 'string' || path.trim() === '') {
    return problem('enter the field to check, like properties.cart_value.')
  }
  const trimmed = path.trim()
  if (!conditionPath.test(trimmed) || trimmed.length > 200) {
    return problem(
      'the field must start with properties. or traits., like properties.cart_value or traits.plan.',
    )
  }
  if (
    typeof op !== 'string' ||
    !(conditionOps as readonly string[]).includes(op)
  ) {
    return problem('choose how to compare.')
  }
  const known = op as Condition['op']
  if (valueless.has(known)) {
    return { ok: true, condition: { path: trimmed, op: known } }
  }
  if (numericOps.has(known)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return problem('compare with a number.')
    }
    return { ok: true, condition: { path: trimmed, op: known, value } }
  }
  if (typeof value === 'string') {
    if (value.length > limits.channelFieldChars) {
      return problem(
        `use a value of at most ${limits.channelFieldChars} characters.`,
      )
    }
    if (known === 'contains' && value === '') return problem('enter a value.')
    return { ok: true, condition: { path: trimmed, op: known, value } }
  }
  if (
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  ) {
    return { ok: true, condition: { path: trimmed, op: known, value } }
  }
  return problem('enter a value: text, a number, true or false.')
}

type Draft = {
  name: string
  event_name: string
  conditions: unknown[]
  wait_seconds: unknown
  unless_event: unknown
  channel_id: string
  message: Json
}

type Checked =
  | {
      ok: true
      name: string
      eventName: string
      conditions: Condition[]
      waitSeconds: number
      unlessEvent: string | null
    }
  | { ok: false; problem: Problem }

const maxWaitDays = limits.waitSeconds.max / 86_400

/** A whole number of seconds from 0 to 30 days, or the sentence for `invalid_wait_seconds`. */
function checkWait(
  raw: unknown,
): { ok: true; seconds: number } | { ok: false; problem: Problem } {
  const problem = (message: string) => ({
    ok: false as const,
    problem: { code: 'invalid_wait_seconds', message },
  })
  if (raw === null || raw === undefined) return { ok: true, seconds: 0 }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return problem('Enter the wait as a number.')
  }
  if (!Number.isInteger(raw)) {
    return problem('Send the wait as a whole number of seconds.')
  }
  if (raw < limits.waitSeconds.min) {
    return problem('A wait cannot be less than 0.')
  }
  if (raw > limits.waitSeconds.max) {
    return problem(
      `A wait is at most ${maxWaitDays} days. Choose ${maxWaitDays} days or less.`,
    )
  }
  return { ok: true, seconds: raw }
}

/** One event name, or `null` for none (an empty string is none too). */
function checkUnless(
  raw: unknown,
): { ok: true; name: string | null } | { ok: false; problem: Problem } {
  if (raw === null || raw === undefined) return { ok: true, name: null }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      problem: {
        code: 'invalid_unless_event',
        message: 'Enter the "unless" event as a name, or leave it empty.',
      },
    }
  }
  const name = raw.trim()
  if (name === '') return { ok: true, name: null }
  if (name.length > limits.eventName.max) {
    return {
      ok: false,
      problem: {
        code: 'invalid_unless_event',
        message: `An event name is at most ${limits.eventName.max} characters.`,
      },
    }
  }
  return { ok: true, name }
}

/** Name, event and conditions: what needs no lookup. */
function checkBasics(draft: Draft): Checked {
  const name = draft.name.trim()
  if (name.length < limits.ruleName.min) {
    return {
      ok: false,
      problem: { code: 'invalid_name', message: 'Enter a name.' },
    }
  }
  if (name.length > limits.ruleName.max) {
    return {
      ok: false,
      problem: {
        code: 'invalid_name',
        message: `Use a name of at most ${limits.ruleName.max} characters.`,
      },
    }
  }
  const eventName = draft.event_name.trim()
  if (eventName.length < limits.eventName.min) {
    return {
      ok: false,
      problem: {
        code: 'invalid_event_name',
        message: 'Enter the event that starts the rule.',
      },
    }
  }
  if (eventName.length > limits.eventName.max) {
    return {
      ok: false,
      problem: {
        code: 'invalid_event_name',
        message: `An event name is at most ${limits.eventName.max} characters.`,
      },
    }
  }
  if (draft.conditions.length > limits.conditionsPerRule) {
    return {
      ok: false,
      problem: {
        code: 'invalid_conditions',
        message: `A rule takes at most ${limits.conditionsPerRule} conditions.`,
      },
    }
  }
  const conditions: Condition[] = []
  for (const [index, raw] of draft.conditions.entries()) {
    const checked = checkCondition(raw, index)
    if (!checked.ok) return checked
    conditions.push(checked.condition)
  }
  const wait = checkWait(draft.wait_seconds)
  if (!wait.ok) return wait
  const unless = checkUnless(draft.unless_event)
  if (!unless.ok) return unless
  return {
    ok: true,
    name,
    eventName,
    conditions,
    waitSeconds: wait.seconds,
    unlessEvent: unless.name,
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

/**
 * The message against the provider's template of now. A provider that cannot be
 * asked does not stop the save: the rule is kept with a `warning`.
 */
async function checkTemplate(
  c: Context<AppEnv>,
  channel: typeof channels.$inferSelect,
  adapter: ChannelAdapter,
  message: Json,
): Promise<
  | { ok: true; message: Json; warning: string | null }
  | { ok: false; problem: Problem }
> {
  if (!adapter.listTemplates) return { ok: true, message, warning: null }
  const config = await openConfigOrNull(c, channel)
  const list = config
    ? await adapter.listTemplates(config, message)
    : { ok: false as const, problem: configUnreadableProblem }
  if (!list.ok) {
    return {
      ok: true,
      message,
      warning: list.problem.setup
        ? null
        : `Saved, but the template could not be checked. ${list.problem.title} ${list.problem.next.join(' ')}`,
    }
  }
  const template = templateOf(list.templates, message)
  const whole = template
    ? completeMessage(template, adapter.messageFields, message)
    : message
  const problem = templateProblem(template, adapter.messageFields, whole)
  if (problem) {
    return {
      ok: false,
      problem: {
        code: `invalid_message.${problem.field}`,
        message: problem.message,
      },
    }
  }
  return { ok: true, message: whole, warning: null }
}

/** The channel and the message against that channel's kind, and for a rule that is on against its template. */
async function checkChannelAndMessage(
  c: Context<AppEnv>,
  channelId: string,
  message: Json,
  enabled: boolean,
): Promise<
  | {
      ok: true
      channel: typeof channels.$inferSelect
      message: Json
      warning: string | null
    }
  | { ok: false; problem: Problem }
> {
  if (channelId.trim() === '') {
    return {
      ok: false,
      problem: { code: 'invalid_channel_id', message: 'Choose a channel.' },
    }
  }
  const channel = await findChannel(c, channelId)
  if (!channel) {
    return {
      ok: false,
      problem: {
        code: 'invalid_channel_id',
        message:
          'Choose one of the channels on the Channels screen; this one is not there.',
      },
    }
  }
  const adapter = getChannel(channel.kind)
  if (!adapter) {
    return {
      ok: false,
      problem: {
        code: 'invalid_channel_id',
        message:
          "This channel's kind is no longer available. Choose another channel.",
      },
    }
  }
  const checked = checkFields(adapter.messageFields, message, null)
  if (!checked.ok) {
    return {
      ok: false,
      problem: {
        code: `invalid_message.${checked.key}`,
        message: checked.message,
      },
    }
  }
  const template = messageTemplateProblem(adapter.messageFields, checked.values)
  if (template) {
    return {
      ok: false,
      problem: {
        code: `invalid_message.${template.key}`,
        message: template.message,
      },
    }
  }
  if (!enabled) {
    return { ok: true, channel, message: checked.values, warning: null }
  }
  const live = await checkTemplate(c, channel, adapter, checked.values)
  if (!live.ok) return live
  return { ok: true, channel, message: live.message, warning: live.warning }
}

function refuse(c: Context<AppEnv>, problem: Problem) {
  return apiError(c, 400, problem.code, problem.message)
}

function ruleNotFound(c: Context<AppEnv>) {
  return apiError(c, 404, 'not_found', 'There is no rule with this id.')
}

const ruleLimitMessage = `A product can have ${limits.rulesPerProduct} rules. Delete one before you add another.`

async function findRule(c: Context<AppEnv>, ruleId: string) {
  const [row] = await getDb(c.env)
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.id, ruleId),
        eq(rules.productId, c.var.productId),
        isNull(rules.deletedAt),
      ),
    )
    .limit(1)
  return row ?? null
}

async function channelSummary(c: Context<AppEnv>, channelId: string) {
  const channel = await findChannel(c, channelId)
  return channel ? { name: channel.name, kind: channel.kind } : null
}

export const ruleRoutes = new Hono<AppEnv>()
  /** Oldest first; deleted rules left out. */
  .get('/rules', ownProduct, async (c) => {
    const rows = await getDb(c.env)
      .select({
        rule: rules,
        channelName: channels.name,
        channelKind: channels.kind,
      })
      .from(rules)
      .leftJoin(
        channels,
        and(eq(channels.id, rules.channelId), isNull(channels.deletedAt)),
      )
      .where(and(eq(rules.productId, c.var.productId), isNull(rules.deletedAt)))
      .orderBy(asc(rules.createdAt))
    return c.json({
      rules: rows.map((row) =>
        ruleJson(
          row.rule,
          row.channelName != null && row.channelKind != null
            ? { name: row.channelName, kind: row.channelKind }
            : null,
        ),
      ),
    })
  })
  .post('/rules', ownProduct, jsonBody(createBody), async (c) => {
    const body = c.req.valid('json')
    const basics = checkBasics(body)
    if (!basics.ok) return refuse(c, basics.problem)
    const target = await checkChannelAndMessage(
      c,
      body.channel_id,
      body.message,
      body.enabled,
    )
    if (!target.ok) return refuse(c, target.problem)

    const now = Date.now()
    const row: RuleRow = {
      id: `rule_${crypto.randomUUID()}`,
      productId: c.var.productId,
      name: basics.name,
      eventName: basics.eventName,
      conditions: JSON.stringify(basics.conditions),
      waitSeconds: basics.waitSeconds,
      unlessEvent: basics.unlessEvent,
      channelId: target.channel.id,
      message: JSON.stringify(target.message),
      enabled: body.enabled,
      testedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    // One statement, so two saves at once cannot pass the limit together.
    const result = await getDb(c.env).run(sql`
      INSERT INTO rules (id, product_id, name, event_name, conditions, wait_seconds, unless_event, channel_id, message, enabled, created_at, updated_at, deleted_at)
      SELECT ${row.id}, ${row.productId}, ${row.name}, ${row.eventName}, ${row.conditions}, ${row.waitSeconds}, ${row.unlessEvent}, ${row.channelId}, ${row.message}, ${row.enabled ? 1 : 0}, ${now}, ${now}, NULL
      WHERE (
        SELECT count(*) FROM rules
        WHERE product_id = ${row.productId} AND deleted_at IS NULL
      ) < ${limits.rulesPerProduct}
    `)
    if (result.meta.changes === 0) {
      return apiError(c, 409, 'rule_limit', ruleLimitMessage)
    }
    return c.json(
      {
        rule: ruleJson(row, {
          name: target.channel.name,
          kind: target.channel.kind,
        }),
        warning: target.warning,
      },
      201,
    )
  })
  /**
   * The preview under the message: rendered with the latest stored event of
   * that name and its user's profile now. `event: null` when there is none yet.
   */
  .post('/rules/preview', ownProduct, jsonBody(previewBody), async (c) => {
    const body = c.req.valid('json')
    const channel = await findChannel(c, body.channel_id)
    const adapter = channel ? getChannel(channel.kind) : null
    if (!adapter) {
      return apiError(c, 400, 'invalid_channel_id', 'Choose a channel.')
    }
    const [event] = await getDb(c.env)
      .select()
      .from(events)
      .where(
        and(
          eq(events.productId, c.var.productId),
          eq(events.name, body.event_name.trim()),
        ),
      )
      .orderBy(sql`${events.receivedAt} DESC`, sql`${events.eventId} DESC`)
      .limit(1)
    if (!event) return c.json({ event: null, user: null, fields: null })
    const { properties, traits, fields } = await fillMessage(
      c.env,
      c.var.productId,
      adapter,
      body.message,
      event,
    )
    return c.json({
      event: {
        event_id: event.eventId,
        name: event.name,
        user_id: event.userId,
        occurred_at: isoTime(event.occurredAt),
        received_at: isoTime(event.receivedAt),
        properties,
      },
      user: { id: event.userId, traits },
      fields,
    })
  })
  .get('/rules/:ruleId', ownProduct, async (c) => {
    const row = await findRule(c, c.req.param('ruleId'))
    if (!row) return ruleNotFound(c)
    return c.json({
      rule: ruleJson(row, await channelSummary(c, row.channelId)),
    })
  })
  /**
   * Any of the fields; the rule is checked again as a whole. A rename or
   * turning a rule off needs no channel, so a rule whose channel was removed
   * can still be turned off; turning it on, or a new channel or message, checks both.
   */
  .patch('/rules/:ruleId', ownProduct, jsonBody(editBody), async (c) => {
    const body = c.req.valid('json')
    const row = await findRule(c, c.req.param('ruleId'))
    if (!row) return ruleNotFound(c)
    const draft: Draft = {
      name: body.name ?? row.name,
      event_name: body.event_name ?? row.eventName,
      conditions: body.conditions ?? conditionsOf(row.conditions),
      wait_seconds:
        body.wait_seconds === undefined ? row.waitSeconds : body.wait_seconds,
      unless_event:
        body.unless_event === undefined ? row.unlessEvent : body.unless_event,
      channel_id: body.channel_id ?? row.channelId,
      message: body.message ?? parseObject(row.message),
    }
    const basics = checkBasics(draft)
    if (!basics.ok) return refuse(c, basics.problem)
    const next = {
      name: basics.name,
      eventName: basics.eventName,
      conditions: JSON.stringify(basics.conditions),
      waitSeconds: basics.waitSeconds,
      unlessEvent: basics.unlessEvent,
      channelId: row.channelId,
      message: row.message,
      enabled: body.enabled ?? row.enabled,
      updatedAt: Date.now(),
    }
    const touchesChannel =
      body.channel_id !== undefined ||
      body.message !== undefined ||
      (body.enabled === true && !row.enabled)
    let warning: string | null = null
    if (touchesChannel) {
      const target = await checkChannelAndMessage(
        c,
        draft.channel_id,
        draft.message,
        next.enabled,
      )
      if (!target.ok) return refuse(c, target.problem)
      next.channelId = target.channel.id
      next.message = JSON.stringify(target.message)
      warning = target.warning
    }
    // Test was run on the rule as it was. Turning it on or off changes nothing in it.
    const { enabled: _, ...written } = body
    const edited =
      Object.keys(written).length > 0 &&
      (
        [
          'name',
          'eventName',
          'conditions',
          'waitSeconds',
          'unlessEvent',
          'channelId',
          'message',
        ] as const
      ).some((key) => next[key] !== row[key])
    const [saved] = await getDb(c.env)
      .update(rules)
      .set(edited ? { ...next, testedAt: null } : next)
      .where(and(eq(rules.id, row.id), isNull(rules.deletedAt)))
      .returning()
    if (!saved) return ruleNotFound(c)
    return c.json({
      rule: ruleJson(saved, await channelSummary(c, saved.channelId)),
      warning,
    })
  })
  /**
   * Test: what the saved rule would do with one stored event of its name. It
   * sends nothing and makes no delivery; it keeps only `tested_at`.
   */
  .post('/rules/:ruleId/test', ownProduct, jsonBody(testBody), async (c) => {
    const row = await findRule(c, c.req.param('ruleId'))
    if (!row) return ruleNotFound(c)
    const [event] = await getDb(c.env)
      .select()
      .from(events)
      .where(
        and(
          eq(events.productId, c.var.productId),
          eq(events.eventId, c.req.valid('json').event_id),
          eq(events.name, row.eventName),
        ),
      )
      .limit(1)
    if (!event) {
      return apiError(
        c,
        400,
        'invalid_event_id',
        `There is no ${row.eventName} event with this id. Choose another one.`,
      )
    }
    const tried = await tryRule(
      c.env,
      c.var.productId,
      row,
      await findChannel(c, row.channelId),
      event,
    )
    const now = Date.now()
    // An edit saved meanwhile is not what was tested.
    await getDb(c.env)
      .update(rules)
      .set({ testedAt: now })
      .where(
        and(
          eq(rules.id, row.id),
          eq(rules.updatedAt, row.updatedAt),
          isNull(rules.deletedAt),
        ),
      )
    return c.json({
      event: {
        event_id: event.eventId,
        user_id: event.userId,
        received_at: isoTime(event.receivedAt),
        properties: parseObject(event.properties),
      },
      user: { id: event.userId, traits: tried.traits },
      fields: tried.fields,
      /** What would keep the message from going out. Empty: it would be sent. */
      stops: tried.stops,
      tested_at: isoTime(now),
    })
  })
  /** What a person is shown before the rule is turned on. */
  .get('/rules/:ruleId/reach', ownProduct, async (c) => {
    const row = await findRule(c, c.req.param('ruleId'))
    if (!row) return ruleNotFound(c)
    return c.json({
      event_name: row.eventName,
      ...(await ruleReach(c.env, c.var.productId, row, Date.now())),
    })
  })
  /** Sets `deleted_at`. Deliveries not yet sent end as `skipped: rule_off`. */
  .delete('/rules/:ruleId', ownProduct, async (c) => {
    const row = await findRule(c, c.req.param('ruleId'))
    if (!row) return ruleNotFound(c)
    const now = Date.now()
    await getDb(c.env)
      .update(rules)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(rules.id, row.id))
    return c.json({ ok: true })
  })
