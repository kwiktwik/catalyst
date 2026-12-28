import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { type ChannelAdapter, getChannel } from '../channels'
import {
  completeMessage,
  templateOf,
  templateProblem,
} from '../channels/templates'
import { getDb, plain } from '../db/client'
import { deliveries, events, rules } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { type Condition, conditionOps, conditionPath } from '../pipeline/match'
import {
  messageTemplateProblem,
  unsubscribeLinkProblem,
} from '../pipeline/message'
import { endWaiting, leaveOldLine } from '../pipeline/pace'
import { leaveLinePaused, letParkedGo } from '../pipeline/pause'
import { previewOn } from '../preview'
import { retryHoursProblem } from '../retry-hours'
import { parseObject, ruleReach, tryRule } from '../rule-check'
import { readSensitive } from '../sensitive'
import {
  type Actor,
  changedRefusal,
  recordChange,
  revisionField,
} from './changes'
import { checkFields } from './channel-fields'
import {
  type ChannelRow,
  configUnreadableProblem,
  findChannel,
  openConfigOrNull,
} from './channels'
import { invalid, notFound, Refusal } from './refusal'
import {
  conditionsOf,
  findRule,
  flowFrom,
  type RuleRow,
  readRule,
  ruleJson,
  withChannel,
} from './rules'

/**
 * Creating, editing, testing and deleting rules, for `/api` and `/mcp`.
 * A rule is checked whole on save: an event name, up to 10 conditions, a
 * channel of this product, and a message with the fields that channel's kind
 * declares and templates that parse, a wait of 0 to 30 days in seconds, and an
 * optional "unless" event name. A rule that is on is also checked against the
 * provider's template, for a kind that lists them.
 */

type Json = Record<string, unknown>

const nameField = z.string({ error: 'Enter a name.' })
const eventField = z.string({ error: 'Enter the event that starts the rule.' })
const conditionsField = z.array(z.unknown(), {
  error: 'Send the conditions as a list.',
})
const channelField = z.string({ error: 'Choose a channel.' })
const messageField = z.record(z.string(), z.unknown(), {
  error: 'Send the message as a JSON object.',
})
const transactionalField = z.boolean({
  error: 'Send transactional as true or false.',
})
const enabledField = z.boolean({ error: 'Send enabled as true or false.' })

export const newRuleBody = z.object({
  name: nameField,
  event_name: eventField,
  conditions: conditionsField.default([]),
  wait_seconds: z.unknown().default(0),
  unless_event: z.unknown().default(null),
  channel_id: channelField,
  message: messageField.default({}),
  retry_hours: z.unknown().default(null),
  transactional: transactionalField.default(false),
  enabled: enabledField.default(true),
})

export const ruleEditBody = z.object({
  name: nameField.optional(),
  event_name: eventField.optional(),
  conditions: conditionsField.optional(),
  wait_seconds: z.unknown().optional(),
  unless_event: z.unknown().optional(),
  channel_id: channelField.optional(),
  message: messageField.optional(),
  retry_hours: z.unknown().optional(),
  transactional: transactionalField.optional(),
  enabled: enabledField.optional(),
  /** The one the edit was made from. Without it the edit is saved whatever happened since. */
  revision: revisionField,
})

export const ruleTestBody = z.object({
  event_id: z.string({ error: 'Choose an event.' }).max(limits.eventId.max),
})

const numericOps = new Set(['gt', 'gte', 'lt', 'lte'])
const valueless = new Set(['exists', 'not_exists'])

/** One condition from the request, checked, or the refusal `invalid_conditions.<index>`. */
export function checkCondition(raw: unknown, index: number): Condition {
  const problem = (message: string) =>
    invalid(`conditions.${index}`, `Condition ${index + 1}: ${message}`)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw problem('send it as { path, op, value }.')
  }
  const { path, op, value } = raw as Json
  if (typeof path !== 'string' || path.trim() === '') {
    throw problem('enter the field to check, like properties.cart_value.')
  }
  const trimmed = path.trim()
  if (!conditionPath.test(trimmed) || trimmed.length > 200) {
    throw problem(
      'the field must start with properties. or traits., like properties.cart_value or traits.plan.',
    )
  }
  if (
    typeof op !== 'string' ||
    !(conditionOps as readonly string[]).includes(op)
  ) {
    throw problem('choose how to compare.')
  }
  const known = op as Condition['op']
  if (valueless.has(known)) return { path: trimmed, op: known }
  if (numericOps.has(known)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw problem('compare with a number.')
    }
    return { path: trimmed, op: known, value }
  }
  if (typeof value === 'string') {
    if (value.length > limits.channelFieldChars) {
      throw problem(
        `use a value of at most ${limits.channelFieldChars} characters.`,
      )
    }
    if (known === 'contains' && value === '') throw problem('enter a value.')
    return { path: trimmed, op: known, value }
  }
  if (
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  ) {
    return { path: trimmed, op: known, value }
  }
  throw problem('enter a value: text, a number, true or false.')
}

const maxWaitDays = limits.waitSeconds.max / 86_400

/** A whole number of seconds from 0 to 30 days. */
function checkWait(raw: unknown): number {
  if (raw === null || raw === undefined) return 0
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw invalid('wait_seconds', 'Enter the wait as a number.')
  }
  if (!Number.isInteger(raw)) {
    throw invalid('wait_seconds', 'Send the wait as a whole number of seconds.')
  }
  if (raw < limits.waitSeconds.min) {
    throw invalid('wait_seconds', 'A wait cannot be less than 0.')
  }
  if (raw > limits.waitSeconds.max) {
    throw invalid(
      'wait_seconds',
      `A wait is at most ${maxWaitDays} days. Choose ${maxWaitDays} days or less.`,
    )
  }
  return raw
}

/** One event name, or `null` for none (an empty string is none too). */
function checkUnless(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') {
    throw invalid(
      'unless_event',
      'Enter the "unless" event as a name, or leave it empty.',
    )
  }
  const name = raw.trim()
  if (name === '') return null
  if (name.length > limits.eventName.max) {
    throw invalid(
      'unless_event',
      `An event name is at most ${limits.eventName.max} characters.`,
    )
  }
  return name
}

/** The slow ladder as it is stored, or `null` for none (an empty list is none too). */
function checkRetryHours(raw: unknown): string | null {
  if (raw == null || (Array.isArray(raw) && raw.length === 0)) return null
  const problem = retryHoursProblem(raw)
  if (problem) throw invalid('retry_hours', problem)
  return JSON.stringify(raw)
}

type Draft = {
  name: string
  event_name: string
  conditions: unknown[]
  wait_seconds: unknown
  unless_event: unknown
  channel_id: string
  message: Json
  retry_hours: unknown
}

/** Name, event, conditions and timing: what needs no lookup, as it is stored. */
function checkBasics(draft: Draft) {
  const name = draft.name.trim()
  if (name.length < limits.ruleName.min) throw invalid('name', 'Enter a name.')
  if (name.length > limits.ruleName.max) {
    throw invalid(
      'name',
      `Use a name of at most ${limits.ruleName.max} characters.`,
    )
  }
  const eventName = draft.event_name.trim()
  if (eventName.length < limits.eventName.min) {
    throw invalid('event_name', 'Enter the event that starts the rule.')
  }
  if (eventName.length > limits.eventName.max) {
    throw invalid(
      'event_name',
      `An event name is at most ${limits.eventName.max} characters.`,
    )
  }
  if (draft.conditions.length > limits.conditionsPerRule) {
    throw invalid(
      'conditions',
      `A rule takes at most ${limits.conditionsPerRule} conditions.`,
    )
  }
  return {
    name,
    eventName,
    conditions: JSON.stringify(draft.conditions.map(checkCondition)),
    waitSeconds: checkWait(draft.wait_seconds),
    unlessEvent: checkUnless(draft.unless_event),
    retryHours: checkRetryHours(draft.retry_hours),
  }
}

/** With the part switched off no message becomes transactional. One that is stays so (docs/UNSUBSCRIBE.md). */
export const transactionalOff =
  'Transactional messages are switched off in this installation. Leave "transactional" out.'

type CheckedMessage = { message: Json; warning: string | null }

/**
 * The message against the provider's template of now, completed from it. When
 * the provider cannot be asked, `unchecked` says why.
 */
export async function compareWithTemplate(
  env: Bindings,
  channel: ChannelRow,
  adapter: ChannelAdapter,
  message: Json,
  transactional: boolean,
): Promise<{
  message: Json
  problem: { field: string; message: string } | null
  unchecked: string | null
}> {
  if (!adapter.listTemplates) {
    return { message, problem: null, unchecked: null }
  }
  const config = await openConfigOrNull(env, channel)
  const list = config
    ? await adapter.listTemplates(config, message)
    : { ok: false as const, problem: configUnreadableProblem }
  if (!list.ok) {
    const { setup, title, next } = list.problem
    return {
      message,
      problem: null,
      unchecked: setup ? null : `${title} ${next.join(' ')}`,
    }
  }
  const template = templateOf(list.templates, message)
  const whole = template
    ? completeMessage(template, adapter.messageFields, message)
    : message
  return {
    message: whole,
    problem: templateProblem(
      template,
      adapter.messageFields,
      whole,
      transactional,
    ),
    unchecked: null,
  }
}

/** A provider that cannot be asked does not stop the save: the rule is kept with a `warning`. */
async function checkTemplate(
  env: Bindings,
  channel: ChannelRow,
  adapter: ChannelAdapter,
  message: Json,
  transactional: boolean,
): Promise<CheckedMessage> {
  const compared = await compareWithTemplate(
    env,
    channel,
    adapter,
    message,
    transactional,
  )
  const { problem, unchecked } = compared
  if (problem) throw invalid(`message.${problem.field}`, problem.message)
  return {
    message: compared.message,
    warning:
      unchecked === null
        ? null
        : `Saved, but the template could not be checked. ${unchecked}`,
  }
}

/** The channel and the message against that channel's kind, and for a rule that is on against its template. */
async function checkChannelAndMessage(
  env: Bindings,
  productId: string,
  channelId: string,
  message: Json,
  { enabled, transactional }: { enabled: boolean; transactional: boolean },
): Promise<CheckedMessage & { channel: ChannelRow }> {
  if (channelId.trim() === '') throw invalid('channel_id', 'Choose a channel.')
  const channel = await findChannel(env, productId, channelId)
  if (!channel) {
    throw invalid(
      'channel_id',
      'Choose one of the channels on the Channels screen; this one is not there.',
    )
  }
  const adapter = getChannel(channel.kind)
  if (!adapter) {
    throw invalid(
      'channel_id',
      "This channel's kind is no longer available. Choose another channel.",
    )
  }
  const values = checkFields('message', adapter.messageFields, message, null)
  const template = messageTemplateProblem(adapter.messageFields, values)
  if (template) throw invalid(`message.${template.key}`, template.message)
  const link = transactional
    ? unsubscribeLinkProblem(adapter.messageFields, values)
    : null
  if (link) throw invalid(`message.${link.key}`, link.message)
  return {
    channel,
    ...(enabled
      ? await checkTemplate(env, channel, adapter, values, transactional)
      : { message: values, warning: null }),
  }
}

const noRule = 'There is no rule with this id.'

/** A rule that can still be changed, tested or turned on: not one a flow took over. */
export async function requireRule(
  env: Bindings,
  productId: string,
  ruleId: string,
): Promise<RuleRow> {
  const row = await findRule(env, productId, ruleId)
  if (!row) throw notFound(noRule)
  if (row.retiredAt !== null) {
    const flow = await flowFrom(env, productId, ruleId)
    throw new Refusal(
      409,
      'rule_converted',
      flow
        ? `This rule is now the flow "${flow.name}". Change the flow instead.`
        : 'This rule is now a flow. Change the flow instead.',
      flow ? { flow_id: flow.id } : undefined,
    )
  }
  return row
}

/** The rule an earlier call with this `request_id` made, or `null`. */
async function madeBefore(
  env: Bindings,
  productId: string,
  requestId: string | null,
) {
  if (requestId === null) return null
  const [row] = await getDb(env)
    .select()
    .from(rules)
    .where(and(eq(rules.productId, productId), eq(rules.requestId, requestId)))
    .limit(1)
  if (!row) return null
  if (row.deletedAt !== null) {
    throw new Refusal(
      409,
      'request_used',
      'This request_id made a rule that was deleted since. Send a new one to make another rule.',
    )
  }
  return { rule: await withChannel(env, productId, row), warning: null }
}

/** `requestId` is an agent's own id for the call: the same one again answers with the rule it made first. */
export async function createRule(
  env: Bindings,
  productId: string,
  actor: Actor,
  body: z.output<typeof newRuleBody>,
  requestId: string | null = null,
) {
  const first = await madeBefore(env, productId, requestId)
  if (first) return first
  const basics = checkBasics(body)
  const { transactional } = body
  if (transactional && !previewOn(env, 'transactional')) {
    throw invalid('transactional', transactionalOff)
  }
  const { channel, message, warning } = await checkChannelAndMessage(
    env,
    productId,
    body.channel_id,
    body.message,
    body,
  )
  const now = Date.now()
  const row: RuleRow = {
    id: `rule_${crypto.randomUUID()}`,
    productId,
    ...basics,
    channelId: channel.id,
    message: JSON.stringify(message),
    enabled: body.enabled,
    testedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    revision: 1,
    requestId,
    retiredAt: null,
    transactional,
    pausedAt: null,
  }
  // One statement, so two saves at once cannot pass the limit together.
  // Every column, in the order of the schema.
  const insert = getDb(env)
    .insert(rules)
    .select(sql`
      SELECT ${row.id}, ${productId}, ${row.name}, ${row.eventName}, ${row.conditions},
        ${row.waitSeconds}, ${row.unlessEvent}, ${row.channelId}, ${row.message},
        ${row.enabled ? 1 : 0}, NULL, ${now}, ${now}, NULL, ${row.revision},
        ${requestId}, NULL, ${row.retryHours}, ${transactional ? 1 : 0}, NULL
      WHERE (
        SELECT count(*) FROM rules
        WHERE product_id = ${productId} AND deleted_at IS NULL AND retired_at IS NULL
      ) < ${limits.rulesPerProduct}
      AND NOT EXISTS (
        SELECT 1 FROM rules
        WHERE product_id = ${productId} AND request_id = ${requestId}
      )`)
  const [inserted] = await getDb(env).batch([
    insert,
    recordChange(env, {
      productId,
      actor,
      action: 'created',
      target: 'rule',
      targetId: row.id,
      details: {
        name: row.name,
        ...(row.enabled && transactional ? { transactional: 1 } : {}),
      },
      now,
    }),
  ])
  if (inserted.meta.changes === 0) {
    // The same call twice at once.
    const other = await madeBefore(env, productId, requestId)
    if (other) return other
    throw new Refusal(
      409,
      'rule_limit',
      `A product can have ${limits.rulesPerProduct} rules. Delete one before you add another.`,
    )
  }
  return {
    rule: ruleJson(row, { name: channel.name, kind: channel.kind }),
    warning,
  }
}

/** What an edit may change, by the name the API gives it. */
const editable = {
  name: 'name',
  event_name: 'eventName',
  conditions: 'conditions',
  wait_seconds: 'waitSeconds',
  unless_event: 'unlessEvent',
  channel_id: 'channelId',
  message: 'message',
  retry_hours: 'retryHours',
  transactional: 'transactional',
} as const satisfies Record<string, keyof RuleRow>

/**
 * The rule as an edit would leave it, or the refusal of that edit. Any of the
 * fields; the rule is checked again as a whole. A rename or turning a rule off
 * needs no channel, so a rule whose channel was removed can still be turned
 * off; turning it on, or a new channel or message, checks both. It writes nothing.
 */
export async function planRuleEdit(
  env: Bindings,
  productId: string,
  ruleId: string,
  { revision, ...body }: z.output<typeof ruleEditBody>,
) {
  const row = await requireRule(env, productId, ruleId)
  if (revision !== undefined && revision !== row.revision) {
    throw await changedRefusal(env, 'rule', row)
  }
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
    retry_hours:
      body.retry_hours === undefined
        ? JSON.parse(row.retryHours ?? 'null')
        : body.retry_hours,
  }
  const next = {
    ...checkBasics(draft),
    channelId: row.channelId,
    message: row.message,
    enabled: body.enabled ?? row.enabled,
    transactional: body.transactional ?? row.transactional,
  }
  const marked = next.transactional && !row.transactional
  if (marked && !previewOn(env, 'transactional')) {
    throw invalid('transactional', transactionalOff)
  }
  let warning: string | null = null
  if (
    body.channel_id !== undefined ||
    body.message !== undefined ||
    marked ||
    (body.enabled === true && !row.enabled)
  ) {
    const target = await checkChannelAndMessage(
      env,
      productId,
      draft.channel_id,
      draft.message,
      next,
    )
    next.channelId = target.channel.id
    next.message = JSON.stringify(target.message)
    warning = target.warning
  }

  // Turning a rule on or off changes nothing in it.
  const { enabled: _, ...written } = body
  const fields =
    Object.keys(written).length === 0
      ? []
      : Object.entries(editable).flatMap(([field, key]) =>
          next[key] === row[key] ? [] : [field],
        )
  return { row, next, fields, warning }
}

export async function updateRule(
  env: Bindings,
  productId: string,
  actor: Actor,
  ruleId: string,
  body: z.output<typeof ruleEditBody>,
) {
  const { revision } = body
  const { row, next, fields, warning } = await planRuleEdit(
    env,
    productId,
    ruleId,
    body,
  )
  const now = Date.now()
  const switched = next.enabled !== row.enabled
  const changed = fields.length > 0 || switched
  const db = getDb(env)
  const kindChanged = fields.includes('transactional')
  const update = db
    .update(rules)
    .set({
      ...next,
      updatedAt: now,
      // On again, it sends.
      ...(next.enabled ? {} : { pausedAt: null }),
      // Test was run on the rule as it was.
      ...(fields.length > 0 ? { testedAt: null } : {}),
      // A save that changes nothing is no reason to refuse someone else's.
      ...(changed ? { revision: sql`${rules.revision} + 1` } : {}),
    })
    .where(
      and(
        eq(rules.id, row.id),
        isNull(rules.deletedAt),
        isNull(rules.retiredAt),
        revision === undefined ? undefined : eq(rules.revision, revision),
      ),
    )
    .returning()
  const [[saved]] = changed
    ? await db.batch([
        update,
        recordChange(env, {
          productId,
          actor,
          action:
            fields.length > 0
              ? 'edited'
              : next.enabled
                ? 'turned_on'
                : 'turned_off',
          target: 'rule',
          targetId: row.id,
          details: {
            name: next.name,
            ...(fields.length > 0
              ? { fields: switched ? [...fields, 'enabled'] : fields }
              : {}),
            ...(next.enabled && next.transactional && (switched || kindChanged)
              ? { transactional: 1 }
              : {}),
          },
          now,
        }),
        // It waits for the pace of the channel it goes through now, or for none.
        ...(fields.includes('channel_id')
          ? [leaveOldLine(env, row.id, now)]
          : []),
        ...(switched && !next.enabled ? [endWaiting(env, row.id, now)] : []),
        // What it has waiting goes in the line of its new kind.
        ...(kindChanged
          ? [
              db
                .update(deliveries)
                .set({
                  transactional: sql`(SELECT r.transactional FROM rules r WHERE r.id = ${row.id})`,
                })
                .where(
                  and(
                    eq(deliveries.ruleId, row.id),
                    isNull(deliveries.flowRunId),
                    sql`status IN ('scheduled', 'queued', 'sending')`,
                  ),
                ),
            ]
          : []),
      ])
    : [await update]
  if (!saved) {
    // Deleted meanwhile, or edited by someone faster.
    throw await changedRefusal(
      env,
      'rule',
      await requireRule(env, productId, ruleId),
    )
  }
  return { rule: await withChannel(env, productId, saved), warning }
}

/**
 * Holds what the rule would send, or lets it go on (`pipeline/pause.ts`). It
 * takes no revision and changes none: pausing must always work.
 */
export async function pauseRule(
  env: Bindings,
  productId: string,
  actor: Actor,
  ruleId: string,
  pause: boolean,
  now = Date.now(),
) {
  const row = await requireRule(env, productId, ruleId)
  if (pause && !row.enabled) {
    throw new Refusal(
      409,
      'rule_off',
      'This rule is off, so there is nothing to pause.',
    )
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE rules SET paused_at = ?2
       WHERE id = ?1 AND deleted_at IS NULL AND retired_at IS NULL
         AND ${pause ? 'enabled = 1 AND paused_at IS NULL' : 'paused_at IS NOT NULL'}`,
    ).bind(row.id, pause ? now : null),
    plain(
      env,
      recordChange(env, {
        productId,
        actor,
        action: pause ? 'paused' : 'resumed',
        target: 'rule',
        targetId: row.id,
        details: { name: row.name },
        now,
      }),
    ),
    ...(pause
      ? [leaveLinePaused(env, row.id, now)]
      : letParkedGo(env, row.id, now)),
  ])
  return readRule(env, productId, ruleId)
}

/** Sets `deleted_at`. Deliveries not yet sent end as `skipped: rule_off`. */
export async function deleteRule(
  env: Bindings,
  productId: string,
  actor: Actor,
  ruleId: string,
  revision?: number,
): Promise<void> {
  const row = await requireRule(env, productId, ruleId)
  const now = Date.now()
  const db = getDb(env)
  const [gone] = await db.batch([
    db
      .update(rules)
      .set({
        deletedAt: now,
        updatedAt: now,
        revision: sql`${rules.revision} + 1`,
      })
      .where(
        and(
          eq(rules.id, row.id),
          isNull(rules.deletedAt),
          isNull(rules.retiredAt),
          revision === undefined ? undefined : eq(rules.revision, revision),
        ),
      )
      .returning({ id: rules.id }),
    recordChange(env, {
      productId,
      actor,
      action: 'deleted',
      target: 'rule',
      targetId: row.id,
      details: { name: row.name },
      now,
    }),
    endWaiting(env, row.id, now),
  ])
  if (gone.length > 0) return
  const left = await findRule(env, productId, ruleId)
  // Someone else deleted it first: it is gone, as asked.
  if (left) throw await changedRefusal(env, 'rule', left)
}

/**
 * Test: what the saved rule would do with one stored event of its name. It
 * sends nothing and makes no delivery; it keeps only `tested_at`.
 */
export async function testRule(
  env: Bindings,
  productId: string,
  ruleId: string,
  eventId: string,
) {
  const row = await requireRule(env, productId, ruleId)
  const db = getDb(env)
  const [event] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.productId, productId),
        eq(events.eventId, eventId),
        eq(events.name, row.eventName),
      ),
    )
    .limit(1)
  if (!event) {
    throw invalid(
      'event_id',
      `There is no ${row.eventName} event with this id. Choose another one.`,
    )
  }
  const now = Date.now()
  const sensitive = await readSensitive(env, productId)
  const tried = await tryRule(
    env,
    productId,
    row,
    await findChannel(env, productId, row.channelId),
    event,
    now,
  )
  // An edit saved meanwhile is not what was tested.
  await db
    .update(rules)
    .set({ testedAt: now })
    .where(
      and(
        eq(rules.id, row.id),
        eq(rules.updatedAt, row.updatedAt),
        isNull(rules.deletedAt),
        isNull(rules.retiredAt),
      ),
    )
  return {
    event: {
      event_id: event.eventId,
      user_id: event.userId,
      received_at: isoTime(event.receivedAt),
      properties: sensitive.properties(parseObject(event.properties)),
    },
    user: { id: event.userId, traits: tried.traits },
    fields: tried.fields,
    /** What would keep the message from going out. Empty: it would be sent. */
    stops: tried.stops,
    /** That it goes out although the person unsubscribed from marketing; else `null`. */
    note: tried.note,
    tested_at: isoTime(now),
  }
}

/** What a person is shown before the rule is turned on. */
export async function readReach(
  env: Bindings,
  productId: string,
  ruleId: string,
) {
  const row = await requireRule(env, productId, ruleId)
  return {
    event_name: row.eventName,
    ...(await ruleReach(env, productId, row, Date.now())),
  }
}
