import { and, asc, count, eq, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, plain } from '../db/client'
import {
  events,
  flowRuns,
  flows,
  flowVersions,
  products,
  rules,
} from '../db/schema'
import type { Bindings } from '../env'
import {
  allSteps,
  type CheckedFlow,
  checkFlow,
  type FlowProblem,
} from '../flows/check'
import {
  type DraftStep,
  type Flow,
  type FlowDraft,
  type FlowStep,
  readDraft,
  readShape,
} from '../flows/definition'
import { isSame } from '../flows/same'
import { tryFlow } from '../flows/try'
import { isoTime } from '../http'
import { limits } from '../limits'
import {
  liveVersionOf,
  pauseRetired,
  retireRule,
  ruleWaiting,
  stopRule,
} from '../pipeline/converted'
import { settleFinishing } from '../pipeline/flow-runs'
import { leaveLinePaused, letParkedGo } from '../pipeline/pause'
import { previewOn } from '../preview'
import { parseObject } from '../rule-check'
import {
  type Actor,
  changedRefusal,
  recordChange,
  revisionField,
} from './changes'
import { type ChannelRow, listChannels } from './channels'
import { keyWarnings } from './flow-key'
import { invalid, notFound, Refusal } from './refusal'
import { compareWithTemplate, transactionalOff } from './rule-writes'

/**
 * Flows (docs/FLOWS.md): list, read, create, edit, check, test, publish, turn
 * off and delete. Nothing here sends: running is in `pipeline/flow-events.ts`
 * and `pipeline/flow-runs.ts`. A caller must have found the preview feature
 * `flows` on (`preview.ts`).
 */

type FlowRow = typeof flows.$inferSelect

const nameField = z.string({ error: 'Enter a name.' })

export const newFlowBody = z.object({
  name: nameField,
  /** Left out: an empty one. */
  draft: z.unknown().optional(),
})

export const flowEditBody = z.object({
  name: nameField.optional(),
  /** The whole draft; it replaces the stored one. */
  draft: z.unknown().optional(),
  /** The one the edit was made from. Without it the edit is saved whatever happened since. */
  revision: revisionField,
})

export const flowTestBody = z.object({
  event_id: z.string({ error: 'Choose an event.' }).max(limits.eventId.max),
})

export const flowCopyBody = z.object({
  /** Another product of the same account. */
  product_id: z.string({ error: 'Choose a product.' }),
})

export const flowPublishBody = z.object({
  /** The draft that was looked at. Without it the stored one is published. */
  revision: revisionField,
  /** What happens to the people on an older version: they finish on it, or stop now. */
  people: z
    .enum(['finish', 'stop'], { error: 'Send people as finish or stop.' })
    .default('finish'),
})

export const flowTurnOffBody = z.object({
  /** What happens to the people inside: they stop now, or finish while nobody new comes in. */
  people: z
    .enum(['stop', 'finish'], { error: 'Send people as stop or finish.' })
    .default('stop'),
})

function checkName(raw: string): string {
  const name = raw.trim()
  if (name.length < limits.flowName.min) throw invalid('name', 'Enter a name.')
  if (name.length > limits.flowName.max) {
    throw invalid(
      'name',
      `Use a name of at most ${limits.flowName.max} characters.`,
    )
  }
  return name
}

/** The rule a flow was made from, until that is deleted. */
type Replaces = {
  id: string
  name: string
  /** The flow was published, and the rule starts nothing any more. */
  retired: boolean
  /** The rule's own messages that still go out. */
  messages_waiting: number
}

/** The version new people enter, how many people are in the flow, on any version, and the rule behind it. */
type Standing = {
  version: { number: number; definition: string } | null
  inside: number
  replaces: Replaces | null
}

const neverPublished: Standing = { version: null, inside: 0, replaces: null }

/** As `liveVersionOf` (`pipeline/converted.ts`). */
export function liveVersionId(row: FlowRow): string | null {
  return row.liveVersionId ?? row.convertedVersionId
}

export function draftOf(row: FlowRow): FlowDraft {
  // Written by `readDraft` and `publishFlow` only.
  return JSON.parse(row.draft) as FlowDraft
}

/** What was last published: what new people go through while the flow is on. `null` before the first time. */
export async function lastPublished(
  env: Bindings,
  row: FlowRow,
): Promise<{ number: number; definition: Flow } | null> {
  const [version] = await getDb(env)
    .select({
      number: flowVersions.number,
      definition: flowVersions.definition,
    })
    .from(flowVersions)
    .where(eq(flowVersions.id, liveVersionId(row) ?? ''))
  return version
    ? {
        number: version.number,
        // Written by `publishFlow` only.
        definition: JSON.parse(version.definition) as Flow,
      }
    : null
}

function flowJson(row: FlowRow, { version, inside, replaces }: Standing) {
  const draft = draftOf(row)
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    /** Its messages are held since then; `null` when it is not paused. */
    paused_at: isoTime(row.pausedAt),
    /** The number of the last published version, `null` before the first. */
    live_version: version?.number ?? null,
    /** The draft is not what was last published. `false` before the first time. */
    unpublished_changes:
      version !== null && !isSame(draft, JSON.parse(version.definition)),
    people_inside: inside,
    /** `null` unless it was made from a rule. */
    replaces,
    draft,
    /** When Test was last run on the draft as it is now; `null` after an edit of it. */
    tested_at: isoTime(row.testedAt),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
    /** Send it back with an edit, to be told when someone else was faster. */
    revision: row.draftRevision,
  }
}

export type FlowJson = ReturnType<typeof flowJson>

async function withStanding(env: Bindings, row: FlowRow) {
  const versionId = liveVersionId(row)
  if (versionId === null && row.sourceRuleId === null) {
    return flowJson(row, neverPublished)
  }
  const db = getDb(env)
  const [[version], [people], [rule]] = await db.batch([
    db
      .select({
        number: flowVersions.number,
        definition: flowVersions.definition,
      })
      .from(flowVersions)
      .where(eq(flowVersions.id, versionId ?? '')),
    db
      .select({ inside: count() })
      .from(flowRuns)
      .where(and(eq(flowRuns.flowId, row.id), sql`status = 'active'`)),
    db
      .select({
        id: rules.id,
        name: rules.name,
        enabled: rules.enabled,
        retiredAt: rules.retiredAt,
        waiting: sql<number>`(
          SELECT count(*) FROM deliveries d
          WHERE d.rule_id = ${row.sourceRuleId} AND ${sql.raw(ruleWaiting)}
        )`,
      })
      .from(rules)
      .where(
        and(eq(rules.id, row.sourceRuleId ?? ''), isNull(rules.deletedAt)),
      ),
  ])
  return flowJson(row, {
    version: version ?? null,
    inside: people?.inside ?? 0,
    replaces: rule
      ? {
          id: rule.id,
          name: rule.name,
          retired: rule.retiredAt !== null,
          messages_waiting: rule.enabled ? rule.waiting : 0,
        }
      : null,
  })
}

/** Oldest first, without the drafts; deleted flows left out. */
export async function listFlows(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select({ flow: flows, definition: flowVersions.definition })
    .from(flows)
    .leftJoin(
      flowVersions,
      sql`${flowVersions.id} = coalesce(${flows.liveVersionId}, ${flows.convertedVersionId})`,
    )
    .where(and(eq(flows.productId, productId), isNull(flows.deletedAt)))
    .orderBy(asc(flows.createdAt), asc(flows.id))
  return rows.map(({ flow: row, definition }) => {
    const draft = draftOf(row)
    const live =
      definition === null ? null : (JSON.parse(definition) as FlowDraft)
    // What people go through now, before the first publish what is being written.
    const { trigger, steps } = live ?? draft
    const messages = [...allSteps(steps)].flatMap((step) =>
      step.type === 'message' ? [step] : [],
    )
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      paused_at: isoTime(row.pausedAt),
      unpublished_changes: live !== null && !isSame(draft, live),
      /** What starts it; `''` when no event is chosen yet. */
      trigger_event: trigger.event,
      /** How many conditions the event has to meet. */
      conditions: trigger.conditions.length,
      messages: messages.length,
      /** Of its messages, each once. */
      channel_ids: [
        ...new Set(messages.flatMap((step) => step.channel_id ?? [])),
      ],
      tested_at: isoTime(row.testedAt),
      created_at: isoTime(row.createdAt),
      updated_at: isoTime(row.updatedAt),
      revision: row.draftRevision,
    }
  })
}

async function findFlow(
  env: Bindings,
  productId: string,
  flowId: string,
): Promise<FlowRow | null> {
  const [row] = await getDb(env)
    .select()
    .from(flows)
    .where(
      and(
        eq(flows.id, flowId),
        eq(flows.productId, productId),
        isNull(flows.deletedAt),
      ),
    )
    .limit(1)
  return row ?? null
}

export async function requireFlow(
  env: Bindings,
  productId: string,
  flowId: string,
) {
  const row = await findFlow(env, productId, flowId)
  if (!row) throw notFound('There is no flow with this id.')
  return row
}

export function changedFlow(env: Bindings, row: FlowRow): Promise<Refusal> {
  return changedRefusal(env, 'flow', { ...row, revision: row.draftRevision })
}

export async function readFlow(
  env: Bindings,
  productId: string,
  flowId: string,
) {
  return withStanding(env, await requireFlow(env, productId, flowId))
}

/** The flow an earlier call with this `request_id` made, or `null`. */
async function madeBefore(
  env: Bindings,
  productId: string,
  requestId: string | null,
) {
  if (requestId === null) return null
  const [row] = await getDb(env)
    .select()
    .from(flows)
    .where(and(eq(flows.productId, productId), eq(flows.requestId, requestId)))
    .limit(1)
  if (!row) return null
  if (row.deletedAt !== null) {
    throw new Refusal(
      409,
      'request_used',
      'This request_id made a flow that was deleted since. Send a new one to make another flow.',
    )
  }
  return withStanding(env, row)
}

/** The transactional messages among these steps. */
export function transactionalSteps(steps: DraftStep[]): string[] {
  return [...allSteps(steps)].flatMap((step) =>
    step.type === 'message' && step.transactional ? [step.id] : [],
  )
}

/** The entries about messages and mediums among these steps, each with its step. */
function messageConditions(steps: DraftStep[]) {
  return [...allSteps(steps)].flatMap((step) =>
    step.type === 'condition'
      ? step.all
          .filter(
            (one) => one.message !== undefined || one.medium !== undefined,
          )
          .map((one) => ({ step_id: step.id, entry: JSON.stringify(one) }))
      : [],
  )
}

/**
 * With a part switched off nobody can set what belongs to it: no message
 * becomes transactional, no condition asks about a message or a medium, and no
 * flow gets a key.
 * What has it already, in the draft or as published, stays so.
 */
async function checkSwitches(
  env: Bindings,
  draft: FlowDraft,
  row: FlowRow | null,
): Promise<void> {
  const marked = previewOn(env, 'transactional')
    ? []
    : transactionalSteps(draft.steps)
  const asked = previewOn(env, 'message_conditions')
    ? []
    : messageConditions(draft.steps)
  const key = previewOn(env, 'flow_key') ? undefined : draft.key
  if (marked.length + asked.length === 0 && key === undefined) return
  const published = row && (await lastPublished(env, row))
  const before = [
    ...(row ? draftOf(row).steps : []),
    ...((published?.definition.steps ?? []) as DraftStep[]),
  ]
  if (
    key !== undefined &&
    !(row && draftOf(row).key === key) &&
    published?.definition.key !== key
  ) {
    throw new Refusal(
      400,
      'invalid_key',
      'One run per order is switched off in this installation, so a flow cannot get a key.',
    )
  }
  const wasMarked = new Set(transactionalSteps(before))
  const newlyMarked = marked.find((id) => !wasMarked.has(id))
  if (newlyMarked !== undefined) {
    throw new Refusal(400, 'invalid_transactional', transactionalOff, {
      step_id: newlyMarked,
    })
  }
  const wasAsked = new Set(messageConditions(before).map((one) => one.entry))
  const newlyAsked = asked.find(({ entry }) => !wasAsked.has(entry))
  if (newlyAsked) {
    throw new Refusal(
      400,
      'invalid_condition',
      'Conditions about a message or about where a person can be reached are switched off in this installation.',
      { step_id: newlyAsked.step_id },
    )
  }
}

export async function createFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  body: z.output<typeof newFlowBody>,
  {
    sourceRuleId = null,
    requestId = null,
    keepsParts = false,
  }: {
    /** The rule it is made from (`convert.ts`), which has at most one flow. */
    sourceRuleId?: string | null
    /** An agent's own id for the call: the same one again answers with the flow it made first. */
    requestId?: string | null
    /** It comes from a rule or flow, and keeps what it has there of parts that are switched off. */
    keepsParts?: boolean
  } = {},
) {
  const first = await madeBefore(env, productId, requestId)
  if (first) return first
  const draft = readDraft(body.draft ?? {})
  if (!keepsParts) await checkSwitches(env, draft, null)
  const now = Date.now()
  const row: FlowRow = {
    id: `flow_${crypto.randomUUID()}`,
    productId,
    name: checkName(body.name),
    status: 'draft',
    draft: JSON.stringify(draft),
    draftRevision: 1,
    liveVersionId: null,
    sourceRuleId,
    testedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    convertedVersionId: null,
    requestId,
    pausedAt: null,
  }
  const db = getDb(env)
  const [inserted] = await db.batch([
    // One statement, so two saves at once cannot pass the limit together.
    // Every column, in the order of the schema.
    db.insert(flows).select(sql`
      SELECT ${row.id}, ${productId}, ${row.name}, ${row.status}, ${row.draft},
        ${row.draftRevision}, NULL, ${sourceRuleId}, NULL, ${now}, ${now}, NULL, NULL,
        ${requestId}, NULL
      WHERE (
        SELECT count(*) FROM flows
        WHERE product_id = ${productId} AND deleted_at IS NULL
      ) < ${limits.flowsPerProduct}
      ON CONFLICT DO NOTHING`),
    recordChange(env, {
      productId,
      actor,
      action: 'created',
      target: 'flow',
      targetId: row.id,
      details: { name: row.name },
      now,
    }),
  ])
  if (inserted.meta.changes === 0) {
    // The same call twice at once.
    const other = await madeBefore(env, productId, requestId)
    if (other) return other
    throw new Refusal(
      409,
      'flow_limit',
      `A product can have ${limits.flowsPerProduct} flows. Delete one before you add another.`,
    )
  }
  return withStanding(env, row)
}

/** The draft without its channels: another product has its own. */
function withoutChannels(steps: DraftStep[]): DraftStep[] {
  return steps.map((step) => {
    switch (step.type) {
      case 'message':
        return { ...step, channel_id: null }
      case 'condition':
        return {
          ...step,
          yes: withoutChannels(step.yes),
          no: withoutChannels(step.no),
        }
      default:
        return step
    }
  })
}

/** A new draft in another product of the same account, with the channels to choose again. */
export async function copyFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  flowId: string,
  { product_id: targetId }: z.output<typeof flowCopyBody>,
) {
  const row = await requireFlow(env, productId, flowId)
  const [target] = await getDb(env)
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(
      and(
        eq(products.id, targetId),
        ne(products.id, productId),
        isNull(products.deletedAt),
        sql`${products.accountId} = (SELECT p.account_id FROM products p WHERE p.id = ${productId})`,
      ),
    )
    .limit(1)
  if (!target) {
    throw invalid('product_id', 'Choose another product of this account.')
  }
  const draft = draftOf(row)
  const flow = await createFlow(
    env,
    target.id,
    actor,
    {
      name: row.name,
      draft: { ...draft, steps: withoutChannels(draft.steps) },
    },
    { keepsParts: true },
  )
  return { flow, product: target }
}

/**
 * Saves the name, the draft or both. A draft may have gaps: `readDraft` says
 * what is refused. The people inside and new ones stay on the published version.
 */
export async function updateFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  flowId: string,
  { revision, ...body }: z.output<typeof flowEditBody>,
) {
  const row = await requireFlow(env, productId, flowId)
  if (revision !== undefined && revision !== row.draftRevision) {
    throw await changedFlow(env, row)
  }
  const name = body.name === undefined ? row.name : checkName(body.name)
  const read = body.draft === undefined ? null : readDraft(body.draft)
  if (read) await checkSwitches(env, read, row)
  const draft = read ? JSON.stringify(read) : row.draft
  const fields = [
    ...(name === row.name ? [] : ['name']),
    ...(draft === row.draft ? [] : ['draft']),
  ]
  if (fields.length === 0) return withStanding(env, row)
  const now = Date.now()
  const db = getDb(env)
  const [[saved]] = await db.batch([
    db
      .update(flows)
      .set({
        // Only what was sent, so a rename does not write an older draft back.
        ...(body.name === undefined ? {} : { name }),
        ...(body.draft === undefined ? {} : { draft }),
        // Test was run on the draft as it was.
        ...(draft === row.draft ? {} : { testedAt: null }),
        updatedAt: now,
        draftRevision: sql`${flows.draftRevision} + 1`,
      })
      .where(
        and(
          eq(flows.id, row.id),
          isNull(flows.deletedAt),
          revision === undefined
            ? undefined
            : eq(flows.draftRevision, revision),
        ),
      )
      .returning(),
    recordChange(env, {
      productId,
      actor,
      action: 'edited',
      target: 'flow',
      targetId: row.id,
      details: { name, fields },
      now,
    }),
  ])
  if (!saved) {
    // Deleted meanwhile, or edited by someone faster.
    throw await changedFlow(env, await requireFlow(env, productId, flowId))
  }
  return withStanding(env, saved)
}

/**
 * The runs inside a flow end now. In the batch after the write that turned the
 * flow off or, with `deleted`, deleted it: until then an event may still start one.
 */
function stopEveryone(
  env: Bindings,
  flowId: string,
  now: number,
  { deleted }: { deleted: boolean },
) {
  // Only after the write that did it: a delete may have been refused.
  const over = deleted ? 'deleted_at IS NOT NULL' : "status <> 'on'"
  return env.DB.prepare(
    `UPDATE flow_runs SET status = 'ended', exit_reason = 'flow_off', step_id = NULL,
       due_at = NULL, lease_until = NULL, updated_at = ?2
     WHERE flow_id = ?1 AND status = 'active'
       AND EXISTS (SELECT 1 FROM flows WHERE id = ?1 AND ${over})`,
  ).bind(flowId, now)
}

/**
 * Whoever came to the end of a flow may still have a message that waits days for
 * its next slow try, the night for its allowed hours, the pace of its channel or the end of a pause. Stopping means none goes
 * out any more. One that is about to go out still does, but is not held from now
 * on (`hold` in `dispatch.ts`). In the same batch.
 */
function stopWaitingMessages(
  env: Bindings,
  flowId: string,
  now: number,
  /** `f` is the flow and `d` the message. */
  { reason, only }: { reason: 'flow_off' | 'version_stopped'; only: string },
  ...values: string[]
) {
  const stopped = `d.rule_id = ?1 AND d.flow_run_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM flows f WHERE f.id = ?1 AND ${only})`
  return [
    env.DB.prepare(
      `UPDATE deliveries AS d SET status = 'skipped', reason = ?3, lease_until = NULL, updated_at = ?2
       WHERE d.status IN ('scheduled', 'queued') AND (d.not_now > 0 OR d.held_until IS NOT NULL OR d.paced_on IS NOT NULL
         OR EXISTS (SELECT 1 FROM flows p WHERE p.id = ?1 AND p.paused_at IS NOT NULL)) AND ${stopped}`,
    ).bind(flowId, now, reason, ...values),
    env.DB.prepare(
      `UPDATE deliveries AS d SET stopped_as = ?3, updated_at = max(d.updated_at, ?2)
       WHERE d.status IN ('scheduled', 'queued', 'sending') AND ${stopped}`,
    ).bind(flowId, now, reason, ...values),
  ]
}

/** Everyone who is not on `versionId` stops now, in the batch that made it the live one. */
function stopOldVersions(
  env: Bindings,
  flowId: string,
  versionId: string,
  now: number,
) {
  return env.DB.prepare(
    `UPDATE flow_runs SET status = 'ended', exit_reason = 'version_stopped', step_id = NULL,
       due_at = NULL, lease_until = NULL, updated_at = ?3
     WHERE flow_id = ?1 AND status = 'active' AND version_id <> ?2
       AND EXISTS (SELECT 1 FROM flows f WHERE f.id = ?1 AND ${liveVersionOf} = ?2)`,
  ).bind(flowId, versionId, now)
}

/**
 * Turns a flow off. With `finish`, or while a message of someone who came to
 * the end is still being tried, it is `finishing` until the last one is over
 * (`settleFinishing`). The rule it replaced goes with it (`converted.ts`). It
 * takes no revision: stopping must always work.
 */
export async function turnOffFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  flowId: string,
  { people }: z.output<typeof flowTurnOffBody>,
) {
  const row = await requireFlow(env, productId, flowId)
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE flows SET status = 'finishing', updated_at = ?2, draft_revision = draft_revision + 1
       WHERE id = ?1 AND deleted_at IS NULL AND (status = 'on' OR (status = 'finishing' AND ?3))`,
    ).bind(row.id, now, people === 'stop' ? 1 : 0),
    plain(
      env,
      recordChange(env, {
        productId,
        actor,
        action: 'turned_off',
        target: 'flow',
        targetId: row.id,
        details: { name: row.name },
        now,
      }),
    ),
    ...(people === 'stop'
      ? [
          stopEveryone(env, row.id, now, { deleted: false }),
          ...stopWaitingMessages(env, row.id, now, {
            reason: 'flow_off',
            only: "f.status <> 'on'",
          }),
          ...stopRule(env, row.id, now, { deleted: false }),
        ]
      : []),
    ...settleFinishing(env, row.id, now),
  ])
  return readFlow(env, productId, flowId)
}

/**
 * Holds what the flow would send, or lets it go on (`pipeline/pause.ts`).
 * People still enter and go on. It takes no revision and changes none: pausing
 * must always work.
 */
export async function pauseFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  flowId: string,
  pause: boolean,
  now = Date.now(),
) {
  const row = await requireFlow(env, productId, flowId)
  if (pause && row.status !== 'on' && row.status !== 'finishing') {
    throw new Refusal(
      409,
      'flow_off',
      'This flow is not on, so there is nothing to pause.',
    )
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE flows SET paused_at = ?2
       WHERE id = ?1 AND deleted_at IS NULL
         AND ${pause ? "status IN ('on', 'finishing') AND paused_at IS NULL" : 'paused_at IS NOT NULL'}`,
    ).bind(row.id, pause ? now : null),
    plain(
      env,
      recordChange(env, {
        productId,
        actor,
        action: pause ? 'paused' : 'resumed',
        target: 'flow',
        targetId: row.id,
        details: { name: row.name },
        now,
      }),
    ),
    pauseRetired(env, row.id),
    ...(pause
      ? [leaveLinePaused(env, row.id, now)]
      : letParkedGo(env, row.id, now)),
  ])
  return readFlow(env, productId, flowId)
}

/**
 * Sets `deleted_at`. Everyone inside stops; a message still being tried for
 * someone who had come to the end goes out.
 */
export async function deleteFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  flowId: string,
  revision?: number,
): Promise<void> {
  const row = await requireFlow(env, productId, flowId)
  const now = Date.now()
  const db = getDb(env)
  const update = db
    .update(flows)
    .set({
      status: sql`CASE status WHEN 'draft' THEN 'draft' ELSE 'off' END`,
      deletedAt: now,
      updatedAt: now,
      draftRevision: sql`${flows.draftRevision} + 1`,
    })
    .where(
      and(
        eq(flows.id, row.id),
        isNull(flows.deletedAt),
        revision === undefined ? undefined : eq(flows.draftRevision, revision),
      ),
    )
  const [gone] = await env.DB.batch([
    plain(env, update),
    plain(
      env,
      recordChange(env, {
        productId,
        actor,
        action: 'deleted',
        target: 'flow',
        targetId: row.id,
        details: { name: row.name },
        now,
      }),
    ),
    stopEveryone(env, row.id, now, { deleted: true }),
    ...stopWaitingMessages(env, row.id, now, {
      reason: 'flow_off',
      only: 'f.deleted_at IS NOT NULL',
    }),
    ...stopRule(env, row.id, now, { deleted: true }),
    ...settleFinishing(env, row.id, now),
  ])
  if (gone?.meta.changes) return
  const left = await findFlow(env, productId, flowId)
  // Someone else deleted it first: it is gone, as asked.
  if (left) throw await changedFlow(env, left)
}

async function checkDraft(
  env: Bindings,
  productId: string,
  draft: FlowDraft,
): Promise<CheckedFlow & { channels: Map<string, ChannelRow> }> {
  const channels = new Map(
    (await listChannels(env, productId)).map(({ channel }) => [
      channel.id,
      channel,
    ]),
  )
  const checked = checkFlow(draft, channels)
  return {
    ...checked,
    warnings: [
      ...checked.warnings,
      ...(await keyWarnings(env, productId, draft, Date.now())),
    ],
    channels,
  }
}

/** The flow with these messages in place of its own, by step id. */
function withMessages(
  flow: Flow,
  messages: ReadonlyMap<string, Record<string, unknown>>,
): Flow {
  const replace = (steps: FlowStep[]): FlowStep[] =>
    steps.map((step) => {
      switch (step.type) {
        case 'message':
          return { ...step, message: messages.get(step.id) ?? step.message }
        case 'condition':
          return { ...step, yes: replace(step.yes), no: replace(step.no) }
        default:
          return step
      }
    })
  return { ...flow, steps: replace(flow.steps) }
}

/** The whole check: the draft by itself, and its messages against the providers' templates of now. */
export async function checkWhole(
  env: Bindings,
  productId: string,
  draft: FlowDraft,
) {
  const { problems, warnings, flow, messages, channels } = await checkDraft(
    env,
    productId,
    draft,
  )
  const compared = await Promise.all(
    // A draft with more messages than a flow has steps is refused as it is.
    messages
      .slice(0, limits.stepsPerFlow)
      .map(async ({ stepId, channel, adapter, message, transactional }) => ({
        stepId,
        ...(await compareWithTemplate(
          env,
          channel,
          adapter,
          message,
          transactional,
        )),
      })),
  )
  return {
    channels,
    /** Empty: the draft is a whole flow. */
    problems: [
      ...problems,
      ...compared.flatMap(({ stepId, problem }) =>
        problem
          ? [
              {
                step_id: stepId,
                field: `message.${problem.field}`,
                message: problem.message,
              },
            ]
          : [],
      ),
    ],
    warnings: [
      ...warnings,
      ...compared.flatMap(({ stepId, unchecked }) =>
        unchecked === null
          ? []
          : [
              {
                step_id: stepId,
                message: `The template could not be checked. ${unchecked}`,
              },
            ],
      ),
    ],
    /** Each message completed from its template, as when a rule is turned on. */
    flow:
      flow &&
      withMessages(
        flow,
        new Map(compared.map(({ stepId, message }) => [stepId, message])),
      ),
  }
}

/**
 * Everything that is missing or wrong in the draft, all at once, each with its
 * step. It also asks the providers for the templates the messages use; one that
 * cannot be asked is a warning, not a problem. Without `templates` it asks
 * nobody: the builder checks after every save, and holds the list itself. It
 * stores nothing.
 */
export async function checkFlowDraft(
  env: Bindings,
  productId: string,
  flowId: string,
  { templates }: { templates: boolean },
) {
  const row = await requireFlow(env, productId, flowId)
  const { problems, warnings } = await (templates ? checkWhole : checkDraft)(
    env,
    productId,
    draftOf(row),
  )
  return {
    problems,
    warnings,
    /** The revision that was checked. */
    revision: row.draftRevision,
  }
}

/**
 * For a draft as an agent sends it. One that cannot be stored is refused with
 * the reason and everything the check finds in the rest of it, so one answer
 * has all there is to correct. `createFlow` and `updateFlow` stop at the first.
 */
export async function requireStorable(
  env: Bindings,
  productId: string,
  raw: unknown,
): Promise<void> {
  const { draft, problems } = readShape(raw)
  const [first] = problems
  if (!first) return
  const checked = await checkWhole(env, productId, draft)
  // A part that could not be read is a gap in the draft, and not missing as well.
  const said = (problem: FlowProblem) =>
    problems.some(
      ({ step_id, field }) =>
        step_id === problem.step_id &&
        (field === '' ||
          field === problem.field ||
          problem.field.startsWith(`${field}.`)),
    )
  const others = checked.problems
    // A step without a usable id has its place for one (`readShape`).
    .map((problem) =>
      problem.step_id?.includes('.')
        ? {
            ...problem,
            step_id: null,
            field: `${problem.step_id}.${problem.field}`,
          }
        : problem,
    )
    .filter((problem) => !said(problem))
  throw new Refusal(
    400,
    first.code,
    'This definition cannot be stored as it is, so nothing was saved.',
    {
      problems: [
        ...problems.map(({ code: _, ...problem }) => problem),
        ...others,
      ],
    },
  )
}

export function unfinished(problems: FlowProblem[], then: string): Refusal {
  return new Refusal(
    409,
    'flow_has_problems',
    `This flow is not finished. Correct what is listed, then ${then}.`,
    { problems },
  )
}

/**
 * Makes the draft the version new people enter, and turns the flow on. People
 * already inside finish on the version they entered, or stop now when `people`
 * says so. The rule the flow was made from is retired with it. A flow that is on
 * with exactly this version is left as it is.
 */
export async function publishFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  flowId: string,
  { revision, people }: z.output<typeof flowPublishBody>,
) {
  const row = await requireFlow(env, productId, flowId)
  if (revision !== undefined && revision !== row.draftRevision) {
    throw await changedFlow(env, row)
  }
  const { problems, warnings, flow } = await checkWhole(
    env,
    productId,
    draftOf(row),
  )
  if (!flow || problems.length > 0) {
    throw unfinished(problems, 'publish it')
  }
  const definition = JSON.stringify(flow)
  const transactional = transactionalSteps(draftOf(row).steps).length
  const wasOn = row.status === 'on'
  // Where the live version is kept; an older Worker looks in the first only.
  const [column, other] =
    row.sourceRuleId === null
      ? ['live_version_id', 'converted_version_id']
      : ['converted_version_id', 'live_version_id']
  const isLive = async () => {
    const live = await env.DB.prepare(
      `SELECT 1 AS hit FROM flows f JOIN flow_versions v ON v.id = f.${column}
       WHERE f.id = ?1 AND f.status = 'on' AND f.${other} IS NULL AND v.definition = ?2`,
    )
      .bind(row.id, definition)
      .first()
    return live !== null
  }
  if (!(wasOn && (await isLive()))) {
    const now = Date.now()
    const versionId = `version_${crypto.randomUUID()}`
    // The revision that was checked, or nothing.
    const stillChecked =
      'id = ?1 AND deleted_at IS NULL AND draft_revision = ?2'
    const [, published] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO flow_versions (id, product_id, flow_id, number, definition, created_at)
         SELECT ?3, product_id, id,
           (SELECT coalesce(max(number), 0) + 1 FROM flow_versions WHERE flow_id = ?1), ?4, ?5
         FROM flows WHERE ${stillChecked}`,
      ).bind(row.id, row.draftRevision, versionId, definition, now),
      // The draft becomes what was published, completed from its templates, so
      // the two are the same until the next edit.
      env.DB.prepare(
        `UPDATE flows SET status = 'on', ${column} = ?3, ${other} = NULL, updated_at = ?4, draft = ?5, draft_revision = draft_revision + 1
         WHERE ${stillChecked}`,
      ).bind(row.id, row.draftRevision, versionId, now, definition),
      plain(
        env,
        recordChange(env, {
          productId,
          actor,
          action: wasOn ? 'edited' : 'turned_on',
          target: 'flow',
          targetId: row.id,
          details: {
            name: row.name,
            ...(wasOn ? { fields: ['published version'] } : {}),
            ...(transactional > 0 ? { transactional } : {}),
          },
          now,
        }),
      ),
      ...(row.sourceRuleId === null
        ? []
        : retireRule(env, row.id, versionId, now, {
            stopOld: people === 'stop',
          })),
      ...(people === 'stop'
        ? [
            stopOldVersions(env, row.id, versionId, now),
            ...stopWaitingMessages(
              env,
              row.id,
              now,
              {
                reason: 'version_stopped',
                only: `${liveVersionOf} = ?4 AND EXISTS (
                  SELECT 1 FROM flow_runs r WHERE r.id = d.flow_run_id AND r.version_id <> ?4)`,
              },
              versionId,
            ),
            ...settleFinishing(env, row.id, now),
          ]
        : []),
    ])
    // Two clicks at once publish one version; anything else is someone's change.
    if (!published?.meta.changes && !(await isLive())) {
      throw await changedFlow(env, await requireFlow(env, productId, flowId))
    }
  }
  return { flow: await readFlow(env, productId, flowId), warnings }
}

/** The stored event a flow is tried with. */
export async function triggerEvent(
  env: Bindings,
  productId: string,
  flow: Flow,
  eventId: string,
) {
  const [event] = await getDb(env)
    .select()
    .from(events)
    .where(
      and(
        eq(events.productId, productId),
        eq(events.eventId, eventId),
        eq(events.name, flow.trigger.event),
      ),
    )
    .limit(1)
  if (!event) {
    throw invalid(
      'event_id',
      `There is no ${flow.trigger.event} event with this id. Choose another one.`,
    )
  }
  return event
}

/**
 * Test: the way one stored event of the trigger's name would take its person
 * through the draft, waits skipped. It sends nothing; it keeps only `tested_at`.
 */
export async function testFlow(
  env: Bindings,
  productId: string,
  flowId: string,
  eventId: string,
) {
  const row = await requireFlow(env, productId, flowId)
  const { problems, flow, channels } = await checkDraft(
    env,
    productId,
    draftOf(row),
  )
  if (!flow) throw unfinished(problems, 'test it')
  const event = await triggerEvent(env, productId, flow, eventId)
  const now = Date.now()
  const tried = await tryFlow(
    env,
    productId,
    flowId,
    flow,
    channels,
    event,
    now,
  )
  // An edit saved meanwhile is not what was tested.
  await getDb(env)
    .update(flows)
    .set({ testedAt: now })
    .where(
      and(
        eq(flows.id, row.id),
        eq(flows.draftRevision, row.draftRevision),
        isNull(flows.deletedAt),
      ),
    )
  return {
    event: {
      event_id: event.eventId,
      user_id: event.userId,
      received_at: isoTime(event.receivedAt),
      properties: tried.sensitive.properties(parseObject(event.properties)),
    },
    user: { id: event.userId, traits: tried.sensitive.traits(tried.traits) },
    /** What would keep this event from starting the flow, or end it. Empty: the person goes the whole path. */
    stops: tried.stops,
    /** The steps the person passes, in order. */
    path: tried.path,
    tested_at: isoTime(now),
    /** The revision that was tested. */
    revision: row.draftRevision,
  }
}
