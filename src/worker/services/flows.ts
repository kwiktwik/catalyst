import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { events, flows } from '../db/schema'
import type { Bindings } from '../env'
import { type CheckedFlow, checkFlow } from '../flows/check'
import { type FlowDraft, readDraft } from '../flows/definition'
import { tryFlow } from '../flows/try'
import { isoTime } from '../http'
import { limits } from '../limits'
import { parseObject } from '../rule-check'
import {
  type Actor,
  changedRefusal,
  recordChange,
  revisionField,
} from './changes'
import { type ChannelRow, listChannels } from './channels'
import { invalid, notFound, Refusal } from './refusal'
import { compareWithTemplate } from './rule-writes'

/**
 * Flows as drafts (docs/FLOWS.md): list, read, create, edit, check, test and
 * delete. Nothing here publishes or sends. A caller must have found the preview
 * feature `flows` on (`preview.ts`).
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

function flowJson(row: FlowRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    // Written by `readDraft` only.
    draft: JSON.parse(row.draft) as FlowDraft,
    /** When Test was last run on the draft as it is now; `null` after an edit of it. */
    tested_at: isoTime(row.testedAt),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
    /** Send it back with an edit, to be told when someone else was faster. */
    revision: row.draftRevision,
  }
}

/** Oldest first, without the drafts; deleted flows left out. */
export async function listFlows(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select({
      id: flows.id,
      name: flows.name,
      status: flows.status,
      event: sql<string>`json_extract(${flows.draft}, '$.trigger.event')`,
      testedAt: flows.testedAt,
      createdAt: flows.createdAt,
      updatedAt: flows.updatedAt,
      revision: flows.draftRevision,
    })
    .from(flows)
    .where(and(eq(flows.productId, productId), isNull(flows.deletedAt)))
    .orderBy(asc(flows.createdAt), asc(flows.id))
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    status: row.status,
    /** The event of the draft's trigger; `''` when none is chosen yet. */
    trigger_event: row.event,
    tested_at: isoTime(row.testedAt),
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
    revision: row.revision,
  }))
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

async function requireFlow(env: Bindings, productId: string, flowId: string) {
  const row = await findFlow(env, productId, flowId)
  if (!row) throw notFound('There is no flow with this id.')
  return row
}

function changedFlow(env: Bindings, row: FlowRow): Promise<Refusal> {
  return changedRefusal(env, 'flow', { ...row, revision: row.draftRevision })
}

export async function readFlow(
  env: Bindings,
  productId: string,
  flowId: string,
) {
  return flowJson(await requireFlow(env, productId, flowId))
}

export async function createFlow(
  env: Bindings,
  productId: string,
  actor: Actor,
  body: z.output<typeof newFlowBody>,
) {
  const now = Date.now()
  const row: FlowRow = {
    id: `flow_${crypto.randomUUID()}`,
    productId,
    name: checkName(body.name),
    status: 'draft',
    draft: JSON.stringify(readDraft(body.draft ?? {})),
    draftRevision: 1,
    liveVersionId: null,
    sourceRuleId: null,
    testedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
  const db = getDb(env)
  const [inserted] = await db.batch([
    // One statement, so two saves at once cannot pass the limit together.
    // Every column, in the order of the schema.
    db.insert(flows).select(sql`
      SELECT ${row.id}, ${productId}, ${row.name}, ${row.status}, ${row.draft},
        ${row.draftRevision}, NULL, NULL, NULL, ${now}, ${now}, NULL
      WHERE (
        SELECT count(*) FROM flows
        WHERE product_id = ${productId} AND deleted_at IS NULL
      ) < ${limits.flowsPerProduct}`),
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
    throw new Refusal(
      409,
      'flow_limit',
      `A product can have ${limits.flowsPerProduct} flows. Delete one before you add another.`,
    )
  }
  return flowJson(row)
}

/** Saves the name, the draft or both. A draft may have gaps: `readDraft` says what is refused. */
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
  const draft =
    body.draft === undefined ? row.draft : JSON.stringify(readDraft(body.draft))
  const fields = [
    ...(name === row.name ? [] : ['name']),
    ...(draft === row.draft ? [] : ['draft']),
  ]
  if (fields.length === 0) return flowJson(row)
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
  return flowJson(saved)
}

/** Sets `deleted_at`. */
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
  const [gone] = await db.batch([
    db
      .update(flows)
      .set({
        deletedAt: now,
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
      .returning({ id: flows.id }),
    recordChange(env, {
      productId,
      actor,
      action: 'deleted',
      target: 'flow',
      targetId: row.id,
      details: { name: row.name },
      now,
    }),
  ])
  if (gone.length > 0) return
  const left = await findFlow(env, productId, flowId)
  // Someone else deleted it first: it is gone, as asked.
  if (left) throw await changedFlow(env, left)
}

async function checkDraft(
  env: Bindings,
  productId: string,
  row: FlowRow,
): Promise<CheckedFlow & { channels: Map<string, ChannelRow> }> {
  const channels = new Map(
    (await listChannels(env, productId)).map(({ channel }) => [
      channel.id,
      channel,
    ]),
  )
  return { ...checkFlow(JSON.parse(row.draft), channels), channels }
}

/**
 * Everything that is missing or wrong in the draft, all at once, each with its
 * step. It also asks the providers for the templates the messages use; one that
 * cannot be asked is a warning, not a problem. It stores nothing.
 */
export async function checkFlowDraft(
  env: Bindings,
  productId: string,
  flowId: string,
) {
  const row = await requireFlow(env, productId, flowId)
  const { problems, messages } = await checkDraft(env, productId, row)
  const compared = await Promise.all(
    // A draft with more messages than a flow has steps is refused as it is.
    messages
      .slice(0, limits.stepsPerFlow)
      .map(async ({ stepId, channel, adapter, message }) => ({
        stepId,
        ...(await compareWithTemplate(env, channel, adapter, message)),
      })),
  )
  return {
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
    warnings: compared.flatMap(({ stepId, unchecked }) =>
      unchecked === null
        ? []
        : [
            {
              step_id: stepId,
              message: `The template could not be checked. ${unchecked}`,
            },
          ],
    ),
    /** The revision that was checked. */
    revision: row.draftRevision,
  }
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
  const { problems, flow, channels } = await checkDraft(env, productId, row)
  if (!flow) {
    throw new Refusal(
      409,
      'flow_has_problems',
      'This flow is not finished. Correct what is listed, then test it.',
      { problems },
    )
  }
  const db = getDb(env)
  const [event] = await db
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
  const tried = await tryFlow(env, productId, flow, channels, event)
  const now = Date.now()
  // An edit saved meanwhile is not what was tested.
  await db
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
      properties: parseObject(event.properties),
    },
    user: { id: event.userId, traits: tried.traits },
    /** What would keep this event from starting the flow, or end it. Empty: the person goes the whole path. */
    stops: tried.stops,
    /** The steps the person passes, in order. */
    path: tried.path,
    tested_at: isoTime(now),
  }
}
