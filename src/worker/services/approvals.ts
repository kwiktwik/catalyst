import { and, eq, gt, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { approvalAsk, approvalButton, approvalDone } from '../approval-words'
import { listBounced } from '../bounces'
import { getDb } from '../db/client'
import {
  type ApprovalAction,
  type approvalStatuses,
  approvals,
  writeKeys,
} from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { idsOfPerson } from '../merges'
import { isMessage, liveVersionOf } from '../pipeline/converted'
import { countHeld } from '../pipeline/pause'
import { previewOn } from '../preview'
import { parseObject, peopleReached, ruleReach } from '../rule-check'
import { lastUnsubscribed } from '../suppressions'
import type { Actor } from './changes'
import { channelTestBody, removeChannel, testChannel } from './channel-writes'
import { channelSummary, findChannel } from './channels'
import { flowDetails } from './flow-details'
import { deleteFlow, pauseFlow, publishFlow } from './flows'
import { mergePeople, previewMerge } from './merge-people'
import {
  allowBounced,
  deletePerson,
  readPerson,
  setSubscription,
} from './people'
import { notFound, Refusal } from './refusal'
import {
  deleteRule,
  pauseRule,
  planRuleEdit,
  ruleEditBody,
  updateRule,
} from './rule-writes'
import {
  findRule,
  previewMessage,
  type RuleRow,
  readRule,
  withChannel,
} from './rules'
import { revokeWriteKey } from './write-keys'

/**
 * What an agent may only ask for (docs/MCP.md, "Approvals"). A tool stores the
 * exact action here; a person sees it on its page and approves or rejects it;
 * Catalyst then runs the stored action once. Nothing here is called with an
 * agent as the one who decides.
 */

type Json = Record<string, unknown>

/** What a tool wants done, already checked by that tool. */
export type Ask = {
  action: ApprovalAction
  /** The rule, flow, channel or write key. */
  target?: { id: string; name: string; revision?: number }
  userId?: string
  input?: Json
}

type Stored = {
  id: string
  product_id: string
  action: ApprovalAction
  target_id: string | null
  target_name: string | null
  target_revision: number | null
  user_id: string | null
  input: string | null
  status: (typeof approvalStatuses)[number]
  result: string | null
  created_at: number
  expires_at: number
  decided_at: number | null
  agent_name: string | null
  decided_by_email: string | null
  /** Of the rule, flow or channel as it is now. `null` once it was deleted. */
  revision_now: number | null
  /** When the person of a waiting resubscribe, or their address, unsubscribed. `null`: they are not. */
  unsubscribed_at: number | null
  /** When the address of the person of a waiting `allow_address` bounced. `null`: it did not. */
  bounced_at: number | null
  /** 1 when the person, or the one they would become part of, was merged with somebody since the agent asked. */
  merged_since: number
}

/** The row with what its standing depends on. `withUnsubscribe` adds the rest. */
const storedSelect = `SELECT a.*, k.name AS agent_name, p.email AS decided_by_email,
    coalesce(r.revision, f.draft_revision, c.revision) AS revision_now,
    a.user_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(json_array(a.user_id, a.input->>'into_user_id')) who
      JOIN user_merges m ON m.product_id = a.product_id AND (m.user_id = who.value OR m.into_user_id = who.value)
      WHERE m.merged_at >= a.created_at) AS merged_since
  FROM approvals a
  LEFT JOIN agent_keys k ON k.id = a.agent_key_id
  LEFT JOIN accounts p ON p.id = a.decided_by
  LEFT JOIN rules r ON r.id = a.target_id AND r.product_id = a.product_id AND r.deleted_at IS NULL
  LEFT JOIN flows f ON f.id = a.target_id AND f.product_id = a.product_id AND f.deleted_at IS NULL
  LEFT JOIN channels c ON c.id = a.target_id AND c.product_id = a.product_id AND c.deleted_at IS NULL`

type Selected = Omit<Stored, 'unsubscribed_at' | 'bounced_at'>

async function withUnsubscribe(env: Bindings, row: Selected): Promise<Stored> {
  const { medium } = parseObject(row.input)
  const about = (action: ApprovalAction) =>
    row.action === action && row.status === 'pending'
  return {
    ...row,
    bounced_at:
      about('allow_address') && row.user_id !== null
        ? ((await listBounced(env, row.product_id, row.user_id)).find(
            (one) => one.medium === medium,
          )?.bouncedAt ?? null)
        : null,
    unsubscribed_at:
      about('resubscribe_person') &&
      row.user_id !== null &&
      typeof medium === 'string'
        ? ((
            await lastUnsubscribed(env, {
              productId: row.product_id,
              medium,
              userId: row.user_id,
            })
          )?.at ?? null)
        : null,
  }
}

async function requireStored(
  env: Bindings,
  productId: string,
  approvalId: string,
): Promise<Stored> {
  const row = await env.DB.prepare(
    `${storedSelect} WHERE a.product_id = ?1 AND a.id = ?2`,
  )
    .bind(productId, approvalId)
    .first<Selected>()
  if (!row) throw notFound('There is no approval with this id.')
  return withUnsubscribe(env, row)
}

export type ApprovalStatus = Stored['status'] | 'expired' | 'changed'

const askAgain = 'The agent has to ask again.'

function isAboutFlow({ action }: { action: ApprovalAction }): boolean {
  return (
    action === 'publish_flow' ||
    action === 'delete_flow' ||
    action === 'resume_flow'
  )
}

/** With flows switched off nothing may turn one on. The request waits until they are back, or expires. */
function flowsOff(env: Bindings, row: Stored): string | null {
  return isAboutFlow(row) && !previewOn(env, 'flows')
    ? 'Flows are switched off in this Catalyst.'
    : null
}

/** What it changes was edited or removed since the agent asked, as a sentence, or `null`. */
function changedSince(row: Stored): string | null {
  if (row.input === null) {
    return 'The person this is about was deleted after the agent asked.'
  }
  if (row.merged_since === 1) {
    return `This person was merged with another one after the agent asked, so this is no longer what the agent saw. ${askAgain}`
  }
  if (row.target_revision !== null) {
    const what = row.target_id?.startsWith('ch_')
      ? 'channel'
      : isAboutFlow(row)
        ? 'flow'
        : 'rule'
    if (row.revision_now === null) {
      return `This ${what} was removed after the agent asked.`
    }
    if (row.revision_now !== row.target_revision) {
      return `This ${what} was changed after the agent asked, so this is no longer what the agent saw. ${askAgain}`
    }
  }
  if (
    row.unsubscribed_at !== null &&
    row.unsubscribed_at > row.created_at &&
    row.action === 'resubscribe_person'
  ) {
    return 'This person unsubscribed again after the agent asked.'
  }
  if (row.bounced_at !== null && row.bounced_at > row.created_at) {
    return `The address bounced again after the agent asked. ${askAgain}`
  }
  return null
}

/** Where a request stands now, and a sentence that says so. */
function standingOf(
  row: Stored,
  now: number,
): { status: ApprovalStatus; sentence: string } {
  switch (row.status) {
    case 'rejected':
      return {
        status: 'rejected',
        sentence: 'A person rejected this. Nothing was changed.',
      }
    case 'running':
      return {
        status: 'running',
        sentence:
          'A person approved this and it is running. If this stays for more than a minute, "Recent changes" on the Agents screen shows whether it was done.',
      }
    case 'done':
      return { status: 'done', sentence: approvalDone(row.action) }
    case 'failed': {
      const { message } = parseObject(row.result)
      return {
        status: 'failed',
        sentence:
          `A person approved this, but it did not work. ${typeof message === 'string' ? message : ''}`.trim(),
      }
    }
  }
  if (row.expires_at <= now) {
    return {
      status: 'expired',
      sentence: `This request expired. ${askAgain}`,
    }
  }
  const changed = changedSince(row)
  return changed
    ? { status: 'changed', sentence: changed }
    : { status: 'pending', sentence: 'This waits for a person to approve it.' }
}

function approvalJson(row: Stored, now: number) {
  const { status, sentence } = standingOf(row, now)
  const { medium, was_on, into_user_id } = parseObject(row.input)
  const subject = {
    ...row,
    medium: typeof medium === 'string' ? medium : null,
    was_on: was_on === true,
    into_user_id: typeof into_user_id === 'string' ? into_user_id : null,
  }
  return {
    id: row.id,
    action: row.action,
    /** What follows "Claude asks to". */
    ask: approvalAsk(subject),
    button: approvalButton(subject),
    agent: row.agent_name ?? 'An agent',
    status,
    sentence,
    target_id: row.target_id,
    user_id: row.user_id,
    result: row.result === null ? null : parseObject(row.result),
    created_at: isoTime(row.created_at),
    expires_at: isoTime(row.expires_at),
    decided_at: isoTime(row.decided_at),
    /** For the screens. No tool answers with it. */
    decided_by: row.decided_by_email,
  }
}

export type ApprovalJson = ReturnType<typeof approvalJson>

/** Stores what the agent asks for. The same request again, while it waits, is the same approval. */
export async function askApproval(
  env: Bindings,
  productId: string,
  agentKeyId: string,
  { action, target, userId, input = {} }: Ask,
): Promise<ApprovalJson> {
  const now = Date.now()
  const db = getDb(env)
  const stored = JSON.stringify(input)
  const waiting = and(
    eq(approvals.productId, productId),
    eq(approvals.status, 'pending'),
    gt(approvals.expiresAt, now),
  )
  const same = and(
    waiting,
    eq(approvals.agentKeyId, agentKeyId),
    eq(approvals.action, action),
    eq(approvals.input, stored),
    sql`${approvals.targetId} IS ${target?.id ?? null}`,
    sql`${approvals.targetRevision} IS ${target?.revision ?? null}`,
    sql`${approvals.userId} IS ${userId ?? null}`,
  )
  const id = `apr_${crypto.randomUUID()}`
  // One statement, so of two identical requests at once only one is stored.
  // Every column, in the order of the schema.
  const inserted = await db.insert(approvals).select(sql`
    SELECT ${id}, ${productId}, ${agentKeyId}, ${action}, ${target?.id ?? null},
      ${target?.name ?? null}, ${target?.revision ?? null}, ${userId ?? null}, ${stored},
      'pending', NULL, ${now}, ${now + limits.approvalTtlMs}, NULL, NULL
    WHERE (SELECT count(*) FROM approvals WHERE ${waiting}) < ${limits.pendingApprovalsPerProduct}
      AND NOT EXISTS (SELECT 1 FROM approvals WHERE ${same})`)
  if (inserted.meta.changes > 0) return readApproval(env, productId, id)
  const [first] = await db
    .select({ id: approvals.id })
    .from(approvals)
    .where(same)
    .limit(1)
  if (first) return readApproval(env, productId, first.id)
  throw new Refusal(
    409,
    'approval_limit',
    `${limits.pendingApprovalsPerProduct} requests already wait for a person. They have to be approved or rejected first, on the Agents screen.`,
  )
}

export async function readApproval(
  env: Bindings,
  productId: string,
  approvalId: string,
): Promise<ApprovalJson> {
  return approvalJson(
    await requireStored(env, productId, approvalId),
    Date.now(),
  )
}

/** Those a person can still approve, newest first. */
export async function listWaiting(env: Bindings, productId: string) {
  const now = Date.now()
  const { results } = await env.DB.prepare(
    `${storedSelect}
     WHERE a.product_id = ?1 AND a.status = 'pending' AND a.expires_at > ?2
     ORDER BY a.created_at DESC, a.id DESC LIMIT ?3`,
  )
    .bind(productId, now, limits.pendingApprovalsPerProduct)
    .all<Selected>()
  const rows = await Promise.all(
    results.map((row) => withUnsubscribe(env, row)),
  )
  return rows
    .map((row) => approvalJson(row, now))
    .filter((approval) => approval.status === 'pending')
}

const storedMedium = z.object({ medium: z.string() })

const storedMerge = z.object({ into_user_id: z.string() })

/** Of `publish_flow`. `was_on` is only for the words: the revision says that it still is. */
const storedPublish = z.object({
  people: z.enum(['finish', 'stop']),
  was_on: z.boolean(),
})

/** The stored edit of a rule. `enabled` is not in it: that is `turn_on_rule`. */
function storedEdit(row: Stored) {
  return {
    ...ruleEditBody.omit({ enabled: true }).parse(parseObject(row.input)),
    revision: row.target_revision ?? undefined,
  }
}

/** Runs the stored action. Everything it says no to is a `Refusal`. */
async function run(
  env: Bindings,
  productId: string,
  actor: Actor,
  row: Stored,
): Promise<Json> {
  const target = row.target_id ?? ''
  const userId = row.user_id ?? ''
  const revision = row.target_revision ?? undefined
  switch (row.action) {
    case 'revoke_write_key': {
      const key = await revokeWriteKey(env, productId, actor, target)
      return { write_key_id: key.id, revoked_at: key.revoked_at }
    }
    case 'send_test_message': {
      const { result } = await testChannel(
        env,
        productId,
        target,
        channelTestBody.parse(parseObject(row.input)),
        revision,
      )
      if (!result.ok) throw new Refusal(422, 'not_sent', result.reason)
      return { channel_id: target, sent: true }
    }
    case 'remove_channel':
      await removeChannel(env, productId, actor, target, revision)
      return { channel_id: target, removed: true }
    case 'turn_on_rule':
    case 'update_rule': {
      const { rule, warning } = await updateRule(
        env,
        productId,
        actor,
        target,
        row.action === 'turn_on_rule'
          ? { enabled: true, revision }
          : storedEdit(row),
      )
      return {
        rule_id: rule.id,
        enabled: rule.enabled,
        revision: rule.revision,
        warning,
      }
    }
    case 'delete_rule':
      await deleteRule(env, productId, actor, target, revision)
      return { rule_id: target, deleted: true }
    case 'publish_flow': {
      const { people } = storedPublish.parse(parseObject(row.input))
      const { flow, warnings } = await publishFlow(
        env,
        productId,
        actor,
        target,
        { revision, people },
      )
      return {
        flow_id: flow.id,
        flow_status: flow.status,
        live_version: flow.live_version,
        revision: flow.revision,
        warnings,
      }
    }
    case 'delete_flow':
      await deleteFlow(env, productId, actor, target, revision)
      return { flow_id: target, deleted: true }
    case 'resume_rule': {
      const rule = await pauseRule(env, productId, actor, target, false)
      return { rule_id: rule.id, paused_at: rule.paused_at }
    }
    case 'resume_flow': {
      const flow = await pauseFlow(env, productId, actor, target, false)
      return { flow_id: flow.id, paused_at: flow.paused_at }
    }
    case 'resubscribe_person': {
      const { medium } = storedMedium.parse(parseObject(row.input))
      await setSubscription(
        env,
        productId,
        actor,
        { userId, medium },
        'resubscribed',
      )
      return { medium, subscribed: true }
    }
    case 'allow_address': {
      const { medium } = storedMedium.parse(parseObject(row.input))
      await allowBounced(env, productId, actor, { userId, medium })
      return { medium, allowed: true }
    }
    case 'delete_person':
      return { deleted: await deletePerson(env, productId, actor, userId) }
    case 'merge_people': {
      const { into_user_id } = storedMerge.parse(parseObject(row.input))
      return mergePeople(env, productId, actor, {
        from: userId,
        into: into_user_id,
      })
    }
  }
}

/** Why a request can no longer be decided. */
function closed(status: ApprovalStatus, sentence: string): Refusal {
  const code =
    status === 'expired' || status === 'rejected'
      ? `approval_${status}`
      : status === 'changed'
        ? 'changed'
        : 'approval_used'
  return new Refusal(
    409,
    code,
    code === 'approval_used'
      ? `This request was used already. ${sentence}`
      : sentence,
  )
}

/** The request while it can still be decided, else the refusal that says why not. */
async function requirePending(
  env: Bindings,
  productId: string,
  approvalId: string,
  now: number,
): Promise<Stored> {
  const row = await requireStored(env, productId, approvalId)
  const { status, sentence } = standingOf(row, now)
  if (status !== 'pending') throw closed(status, sentence)
  return row
}

/** One statement moves a waiting request on, so of two clicks at once only one does. */
async function decide(
  env: Bindings,
  productId: string,
  approvalId: string,
  accountId: string,
  status: 'running' | 'rejected',
  now: number,
): Promise<void> {
  const { meta } = await getDb(env)
    .update(approvals)
    .set({ status, decidedBy: accountId, decidedAt: now })
    .where(
      and(
        eq(approvals.id, approvalId),
        eq(approvals.productId, productId),
        eq(approvals.status, 'pending'),
        gt(approvals.expiresAt, now),
        // Its user may be deleted at this moment.
        status === 'running' ? isNotNull(approvals.input) : undefined,
      ),
    )
  if (meta.changes > 0) return
  await requirePending(env, productId, approvalId, now)
  throw closed('running', 'Open it again to see how it ended.')
}

/**
 * A person says yes: the stored action runs now, once, and its answer is kept.
 * `accountId` is the one of the browser session; there is no way to call this
 * with an agent key.
 */
export async function approve(
  env: Bindings,
  productId: string,
  accountId: string,
  approvalId: string,
): Promise<ApprovalJson> {
  const now = Date.now()
  const row = await requirePending(env, productId, approvalId, now)
  const off = flowsOff(env, row)
  if (off) throw new Refusal(409, 'flows_off', off)
  await decide(env, productId, approvalId, accountId, 'running', now)
  const finish = (status: 'done' | 'failed', result: Json) =>
    getDb(env)
      .update(approvals)
      .set({ status, result: JSON.stringify(result) })
      .where(eq(approvals.id, approvalId))
  let result: Json
  try {
    result = await run(
      env,
      productId,
      {
        type: 'person',
        id: accountId,
        askedBy: row.agent_name ?? 'an agent',
      },
      row,
    )
  } catch (error) {
    const refusal =
      error instanceof Refusal
        ? error
        : new Refusal(
            500,
            'internal_error',
            'Something went wrong on our side, so it is not sure whether it was done. Look at "Recent changes" on the Agents screen.',
          )
    await finish('failed', { code: refusal.code, message: refusal.message })
    if (refusal !== error) throw error
    throw refusal
  }
  await finish('done', result)
  return readApproval(env, productId, approvalId)
}

export async function reject(
  env: Bindings,
  productId: string,
  accountId: string,
  approvalId: string,
): Promise<ApprovalJson> {
  const now = Date.now()
  await requirePending(env, productId, approvalId, now)
  await decide(env, productId, approvalId, accountId, 'rejected', now)
  return readApproval(env, productId, approvalId)
}

/** A refusal as a sentence for the page, which still shows the rest. */
async function orProblem<T>(
  reading: Promise<T>,
): Promise<{ value: T | null; problem: string | null }> {
  try {
    return { value: await reading, problem: null }
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return { value: null, problem: error.message }
  }
}

/** What a person has to see before a rule sends: as it is, as it would be, whom it reaches and what it says. */
async function ruleDetails(env: Bindings, productId: string, row: Stored) {
  const now = Date.now()
  const id = row.target_id ?? ''
  const edit =
    row.action === 'update_rule'
      ? storedEdit(row)
      : row.action === 'turn_on_rule'
        ? { enabled: true }
        : null
  const [rule, stored, plan] = await Promise.all([
    readRule(env, productId, id),
    findRule(env, productId, id),
    edit ? orProblem(planRuleEdit(env, productId, id, edit)) : null,
  ])
  if (!stored) throw notFound('There is no rule with this id.')
  const next: RuleRow = { ...stored, ...plan?.value?.next }
  const [after, reach, people, preview] = await Promise.all([
    withChannel(env, productId, next),
    ruleReach(env, productId, next, now),
    peopleReached(env, productId, next.eventName, now),
    orProblem(
      previewMessage(env, productId, {
        event_name: next.eventName,
        channel_id: next.channelId,
        message: parseObject(next.message),
      }),
    ),
  ])
  return {
    rule,
    after,
    reach: { ...reach, people },
    preview: preview.value,
    /** What would refuse it if it were approved now. */
    problem: plan?.problem ?? null,
    warning: plan?.value?.warning ?? null,
  }
}

async function channelDetails(env: Bindings, productId: string, row: Stored) {
  const channel = await findChannel(env, productId, row.target_id ?? '')
  const named = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(sql).bind(productId, row.target_id, ...values)
  const [rules, flows] = await env.DB.batch<{ name: string }>([
    named(
      `SELECT name FROM rules
       WHERE product_id = ?1 AND channel_id = ?2 AND enabled = 1 AND deleted_at IS NULL AND retired_at IS NULL
       ORDER BY created_at, id`,
    ),
    // By the live version, and by an older one that still has people inside.
    named(
      `SELECT f.name FROM flows f
       WHERE f.product_id = ?1 AND f.deleted_at IS NULL AND ?3 AND EXISTS (
         SELECT 1 FROM flow_versions v, json_tree(v.definition, '$.steps') t
         WHERE v.flow_id = f.id AND t.key = 'channel_id' AND t.value = ?2 AND (
           (f.status = 'on' AND v.id = ${liveVersionOf})
           OR EXISTS (
             SELECT 1 FROM flow_runs r
             WHERE r.flow_id = f.id AND r.status = 'active' AND r.version_id = v.id
           )
         )
       )
       ORDER BY f.created_at, f.id`,
      previewOn(env, 'flows') ? 1 : 0,
    ),
  ])
  const names = (found: typeof rules) =>
    (found?.results ?? []).map(({ name }) => name)
  return {
    channel: channel && channelSummary(channel),
    /** The rules that are on and send through it. */
    live_rules: names(rules),
    /** The flows that send through it to anyone new, or to someone inside. */
    live_flows: names(flows),
  }
}

async function personDetails(env: Bindings, productId: string, userId: string) {
  const [person, counted] = await Promise.all([
    readPerson(env, productId, userId),
    // A deletion takes the rows of the old ids too.
    env.DB.prepare(
      `SELECT
         (SELECT count(*) FROM events WHERE product_id = ?1 AND user_id IN ${idsOfPerson('?1', '?2')}) AS events,
         (SELECT count(*) FROM deliveries WHERE product_id = ?1 AND user_id IN ${idsOfPerson('?1', '?2')} AND ${isMessage}) AS messages`,
    )
      .bind(productId, userId)
      .first<{ events: number; messages: number }>(),
  ])
  return {
    user_id: person.user_id,
    merged: person.merged,
    unsubscribed: person.unsubscribed,
    bounced: person.bounced,
    events: counted?.events ?? 0,
    messages: counted?.messages ?? 0,
  }
}

async function writeKeyDetails(env: Bindings, productId: string, id: string) {
  const [key] = await getDb(env)
    .select({
      name: writeKeys.name,
      last4: writeKeys.last4,
      createdAt: writeKeys.createdAt,
    })
    .from(writeKeys)
    .where(and(eq(writeKeys.id, id), eq(writeKeys.productId, productId)))
  return key
    ? {
        name: key.name,
        last4: key.last4,
        created_at: isoTime(key.createdAt),
      }
    : null
}

/** Everything the approval page shows. The details are only there while it can be approved. */
export async function approvalPage(
  env: Bindings,
  productId: string,
  approvalId: string,
) {
  const row = await requireStored(env, productId, approvalId)
  const approval = approvalJson(row, Date.now())
  const open = approval.status === 'pending'
  const about = (...actions: ApprovalAction[]) =>
    open && actions.includes(row.action)
  const input = parseObject(row.input)
  const [rule, flow, channel, person, writeKey, held, merge] =
    await Promise.all([
      about('turn_on_rule', 'update_rule', 'delete_rule', 'resume_rule')
        ? ruleDetails(env, productId, row)
        : null,
      about('publish_flow', 'delete_flow', 'resume_flow')
        ? flowDetails(env, productId, row.target_id ?? '', {
            publish: row.action === 'publish_flow',
            people: input.people === 'stop' ? 'stop' : 'finish',
            problem: flowsOff(env, row),
          })
        : null,
      about('send_test_message', 'remove_channel')
        ? channelDetails(env, productId, row)
        : null,
      about('resubscribe_person', 'allow_address', 'delete_person') &&
      row.user_id !== null
        ? personDetails(env, productId, row.user_id)
        : null,
      about('revoke_write_key')
        ? writeKeyDetails(env, productId, row.target_id ?? '')
        : null,
      about('resume_rule', 'resume_flow')
        ? countHeld(env, row.target_id ?? '', Date.now())
        : null,
      about('merge_people') && row.user_id !== null
        ? orProblem(
            previewMerge(env, productId, {
              from: row.user_id,
              into: storedMerge.parse(input).into_user_id,
            }),
          )
        : null,
    ])
  return {
    approval,
    rule,
    flow,
    channel,
    test: about('send_test_message')
      ? {
          to: typeof input.to === 'string' ? input.to : null,
          message: input.message as Json,
        }
      : null,
    person,
    write_key: writeKey,
    /** Of a resume: how many messages go out, and how many are too late. */
    held,
    /** Of a merge: what will move, or why it cannot be done. */
    merge,
  }
}
