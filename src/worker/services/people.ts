import { and, desc, eq, inArray, lt, lte, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { addressKind, addressSpelling, usersWithAddress } from '../addresses'
import { allowAddress, listBounced } from '../bounces'
import { type ChannelAdapter, listChannels, listMediums } from '../channels'
import { getDb } from '../db/client'
import {
  deliveries,
  events,
  profiles,
  type Reach,
  reaches,
  type SuppressionSource,
} from '../db/schema'
import type { Bindings } from '../env'
import {
  type FlowMoment,
  messageFoundSentence,
  reachFoundSentence,
} from '../explain'
import type { DraftStep, Flow } from '../flows/definition'
import { type RunKey, readRunKey } from '../flows/key'
import { findStep, type MessageState, type ReachState } from '../flows/walk'
import { conditionTextIn, messageName } from '../flows/words'
import { isoTime } from '../http'
import { limits } from '../limits'
import { hidden } from '../mask'
import { currentUserId } from '../merges'
import { isMessage } from '../pipeline/converted'
import { readSensitive, type Sensitive } from '../sensitive'
import {
  hasComplaint,
  hasUnsubscribed,
  listSuppressions,
  setReach,
  suppress,
  toldReach,
  unsuppress,
} from '../suppressions'
import { deleteUser } from '../user-data'
import { type Actor, recordChange } from './changes'
import {
  type EventJson,
  eventsJson,
  eventsPerPage,
  parseObject,
  receivedAtOfUser,
} from './events'
import { type DeliveryJson, deliveryJson, joinedSelect } from './messages'
import { invalid, invalidBefore, Refusal, timeCursor } from './refusal'

/** People and what happened to them, for `/api` and `/mcp`. */

/** The old ids of a person, those last merged first, and whether rows of one are still being moved. */
async function mergedIds(env: Bindings, productId: string, userId: string) {
  const { results } = await env.DB.prepare(
    `SELECT user_id, finished_at IS NULL AS moving FROM user_merges
     WHERE product_id = ?1 AND into_user_id = ?2
     ORDER BY finished_at IS NULL DESC, merged_at DESC, user_id LIMIT ?3`,
  )
    .bind(productId, userId, limits.peoplePerPage)
    .all<{ user_id: string; moving: number }>()
  return {
    user_ids: results.map((row) => row.user_id),
    moving: results.some((row) => row.moving === 1),
  }
}

/**
 * A user's traits, the sensitive ones as dots, the mediums they can be reached
 * on, what they unsubscribed from, and whether their address bounced. An unknown
 * user is `profile: null`, not an error. An id that was merged reads the person
 * it is part of, whose id is `user_id`.
 */
export async function readPerson(
  env: Bindings,
  productId: string,
  anyId: string,
) {
  const userId = await currentUserId(env, productId, anyId)
  const [sensitive, [profile], unsubscribed, bounced, merged] =
    await Promise.all([
      readSensitive(env, productId),
      getDb(env)
        .select()
        .from(profiles)
        .where(
          and(eq(profiles.productId, productId), eq(profiles.userId, userId)),
        )
        .limit(1),
      listSuppressions(env, productId, userId),
      listBounced(env, productId, userId),
      mergedIds(env, productId, userId),
    ])
  return {
    user_id: userId,
    profile: profile
      ? {
          traits: sensitive.traits(parseObject(profile.traits)),
          created_at: isoTime(profile.createdAt),
          updated_at: isoTime(profile.updatedAt),
        }
      : null,
    /** The mediums a person has an address on: one switch each. */
    mediums: listMediums({ perUser: true }),
    unsubscribed: unsubscribed.map((row) => ({
      medium: row.medium,
      source: row.source,
      /** `marketing`: they still get transactional messages. */
      reach: row.reach,
      /** Their address unsubscribed (`/v1/unsubscribe` with `addresses`), not they themselves. */
      by_address: row.byAddress,
      created_at: isoTime(row.createdAt),
    })),
    /** The addresses they have now that bounced for good: nothing goes there. */
    bounced: bounced.map((row) => ({
      medium: row.medium,
      address: addressShows(row.medium, sensitive) ? row.address : hidden,
      reason: row.reason,
      bounced_at: isoTime(row.bouncedAt),
    })),
    /** The ids that were merged into this one. `moving`: some of their events and messages are not here yet. */
    merged,
  }
}

/** Whether the trait that holds the addresses of a medium is shown. */
function addressShows(medium: string, sensitive: Sensitive): boolean {
  const trait = addressKind(medium)?.recipientTrait
  return trait ? sensitive.shows(`traits.${trait}`) : true
}

/** A user's latest 50 events, newest first. */
export async function latestEventsOf(
  env: Bindings,
  productId: string,
  anyId: string,
): Promise<EventJson[]> {
  const userId = await currentUserId(env, productId, anyId)
  const rows = await getDb(env)
    .select()
    .from(events)
    .where(and(eq(events.productId, productId), eq(events.userId, userId)))
    .orderBy(desc(receivedAtOfUser), desc(events.eventId))
    .limit(eventsPerPage)
  return eventsJson(env, productId, rows)
}

export const peopleFilters = z.object({
  before: z.string().optional(),
  search: z.string().max(limits.channelFieldChars).optional(),
})

export const timelineFilters = z.object({ before: z.string().optional() })

/** One kind per trait that holds an address: two kinds that read `phone` find the same people. */
function addressKinds(): ChannelAdapter[] {
  const byTrait = new Map<string, ChannelAdapter>()
  for (const adapter of listChannels()) {
    if (adapter.recipientTrait && !byTrait.has(adapter.recipientTrait)) {
      byTrait.set(adapter.recipientTrait, adapter)
    }
  }
  return [...byTrait.values()]
}

/**
 * Last updated first, 50 a page. `search` keeps the users whose id starts with
 * it, and those with exactly that address in a trait a channel kind sends to.
 */
export async function listPeople(
  env: Bindings,
  productId: string,
  query: z.output<typeof peopleFilters>,
) {
  const search = query.search?.trim() ?? ''
  const before = timeCursor(query.before)

  const kinds = addressKinds()
  const where: SQL[] = [eq(profiles.productId, productId)]
  if (search !== '') {
    const found = await Promise.all(
      kinds
        .filter((adapter) => addressSpelling(adapter, search) !== null)
        .map((adapter) => usersWithAddress(env, productId, adapter, search)),
    )
    // A range, not LIKE: exact case, no wildcards, and it reads the primary key.
    const starts = sql`(${profiles.userId} >= ${search} AND ${profiles.userId} < ${search} || char(1114111))`
    const ids = [...new Set(found.flat())]
    where.push(
      ids.length === 0
        ? starts
        : sql`(${starts} OR ${profiles.userId} IN (SELECT value FROM json_each(${JSON.stringify(ids)})))`,
    )
  }
  if (before) {
    const [updatedAt, userId] = before
    const older = or(
      lt(profiles.updatedAt, updatedAt),
      and(eq(profiles.updatedAt, updatedAt), lt(profiles.userId, userId)),
    )
    if (older) where.push(older)
    // SQLite starts at the cursor only with a bound outside the OR. Not with a
    // search: that reads the range of ids, and this could draw it away.
    if (search === '') where.push(lte(profiles.updatedAt, updatedAt))
  }
  const perPage = limits.peoplePerPage
  const [sensitive, rows] = await Promise.all([
    readSensitive(env, productId),
    getDb(env)
      .select()
      .from(profiles)
      .where(and(...where))
      .orderBy(desc(profiles.updatedAt), desc(profiles.userId))
      .limit(perPage + 1),
  ])
  const page = rows.slice(0, perPage)
  const last = page.at(-1)
  return {
    users: page.map((row) => ({
      user_id: row.userId,
      traits: sensitive.traits(parseObject(row.traits)),
      created_at: isoTime(row.createdAt),
      updated_at: isoTime(row.updatedAt),
    })),
    /** The traits `search` also matches exactly: `email`, `phone`. */
    address_traits: kinds.flatMap((adapter) => adapter.recipientTrait ?? []),
    next_before:
      rows.length > perPage && last ? `${last.updatedAt}.${last.userId}` : null,
  }
}

/** In the order of the alphabet: at the same moment the later one is above. */
const timelineTypes = [
  'event',
  'flow_in',
  'flow_step',
  'held_out',
  'message',
  'run_over',
  'unsubscribe',
] as const

type TimelineRow = {
  type: (typeof timelineTypes)[number]
  at: number
  id: string
  source: SuppressionSource | null
}

type TimelineItem =
  | {
      type: 'event'
      at: string
      event: EventJson
    }
  | { type: 'message'; at: string; delivery: DeliveryJson }
  | {
      type: 'flow'
      at: string
      /** For a list's key. */
      id: string
      flow_id: string
      flow_name: string | null
      flow_deleted: boolean
      /** Which order, booking or cart it is about; `null` in a flow without a key. */
      key: RunKey | null
      moment: FlowMoment
    }
  | {
      type: 'unsubscribe'
      at: string
      medium: string
      source: SuppressionSource
      reach: Reach
    }

/** What the version of a flow says about a step somebody passed. `null`: the message says it, or the end of the run. */
function momentOf(
  flow: Flow,
  stepId: string,
  result: string,
  /** `flow_run_steps.found`. */
  found: string | null,
): FlowMoment | null {
  const step = findStep(flow.steps, stepId)
  const steps = flow.steps as DraftStep[]
  if (step?.type === 'wait') return { what: 'waited', seconds: step.seconds }
  if (step?.type !== 'condition') return null
  // Written by `advanceRun` only.
  const states = JSON.parse(found ?? '[]') as (string | null)[]
  return {
    what: 'checked',
    asked: step.all.map(conditionTextIn(steps)).join(' and '),
    held: result === 'yes',
    found: step.all.flatMap((one, index) => {
      const state = states[index]
      if (state == null) return []
      if ('message' in one) {
        const name = messageName(steps, one.message)
        return [messageFoundSentence(name, state as MessageState)]
      }
      return 'medium' in one
        ? [reachFoundSentence(one.medium, state as ReachState)]
        : []
    }),
  }
}

/** The flow items of one page, by `<type>.<id>`. */
async function flowItems(
  env: Bindings,
  productId: string,
  rows: TimelineRow[],
  sensitive: Sensitive,
): Promise<Map<string, TimelineItem>> {
  const idsOf = (...types: TimelineRow['type'][]) =>
    JSON.stringify(
      rows.filter((row) => types.includes(row.type)).map((row) => row.id),
    )
  if (idsOf('flow_in', 'flow_step', 'held_out', 'run_over') === '[]')
    return new Map()
  type Of = {
    flow_id: string
    flow_name: string | null
    deleted_at: number | null
    run_key: string
  }
  const of = 'r.flow_id, r.run_key, f.name AS flow_name, f.deleted_at'
  // CROSS JOIN: SQLite keeps the order, from the page's few ids. Left to choose,
  // it starts from every run and step of the product.
  const [runs, steps, versions, holdouts] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.id, r.exit_reason, ${of}
       FROM json_each(?2) one CROSS JOIN flow_runs r ON r.id = one.value
       LEFT JOIN flows f ON f.id = r.flow_id WHERE r.product_id = ?1`,
    ).bind(productId, idsOf('flow_in', 'run_over')),
    env.DB.prepare(
      `SELECT one.value AS id, s.step_id, s.result, s.found, r.version_id, ${of}
       FROM json_each(?2) one CROSS JOIN flow_run_steps s ON s.rowid = CAST(one.value AS INTEGER)
       CROSS JOIN flow_runs r ON r.id = s.run_id
       LEFT JOIN flows f ON f.id = r.flow_id WHERE s.product_id = ?1`,
    ).bind(productId, idsOf('flow_step')),
    env.DB.prepare(
      `SELECT id, definition FROM flow_versions WHERE product_id = ?1 AND id IN (
         SELECT r.version_id FROM json_each(?2) one
         CROSS JOIN flow_run_steps s ON s.rowid = CAST(one.value AS INTEGER)
         CROSS JOIN flow_runs r ON r.id = s.run_id)`,
    ).bind(productId, idsOf('flow_step')),
    env.DB.prepare(
      `SELECT r.id, ${of}
       FROM json_each(?2) one CROSS JOIN flow_holdouts r ON r.id = one.value
       LEFT JOIN flows f ON f.id = r.flow_id WHERE r.product_id = ?1`,
    ).bind(productId, idsOf('held_out')),
  ])
  const runOf = new Map(
    (
      (runs?.results ?? []) as (Of & {
        id: string
        exit_reason: string | null
      })[]
    ).map((run) => [run.id, run]),
  )
  const stepOf = new Map(
    (
      (steps?.results ?? []) as (Of & {
        id: string
        step_id: string
        result: string
        found: string | null
        version_id: string
      })[]
    ).map((step) => [step.id, step]),
  )
  const holdoutOf = new Map(
    ((holdouts?.results ?? []) as (Of & { id: string })[]).map((one) => [
      one.id,
      one,
    ]),
  )
  const flowOf = new Map(
    ((versions?.results ?? []) as { id: string; definition: string }[]).map(
      // Written by `publishFlow` only.
      (row) => [row.id, JSON.parse(row.definition) as Flow],
    ),
  )
  const items = new Map<string, TimelineItem>()
  const add = (row: TimelineRow, from: Of, moment: FlowMoment | null) => {
    if (!moment) return
    const id = `${row.type}.${row.id}`
    items.set(id, {
      type: 'flow',
      at: isoTime(row.at),
      id,
      flow_id: from.flow_id,
      flow_name: from.flow_name,
      flow_deleted: from.flow_name === null || from.deleted_at !== null,
      key: readRunKey(from.run_key, sensitive),
      moment,
    })
  }
  for (const row of rows) {
    const run = runOf.get(row.id)
    const step = stepOf.get(row.id)
    const holdout = holdoutOf.get(row.id)
    if (row.type === 'flow_in' && run) add(row, run, { what: 'entered' })
    if (row.type === 'held_out' && holdout) {
      add(row, holdout, { what: 'held_out' })
    }
    if (row.type === 'run_over' && run) {
      add(row, run, { what: 'left', reason: run.exit_reason })
    }
    if (row.type === 'flow_step' && step) {
      const flow = flowOf.get(step.version_id)
      add(
        row,
        step,
        flow ? momentOf(flow, step.step_id, step.result, step.found) : null,
      )
    }
  }
  return items
}

/**
 * One user's events, messages, flow steps and unsubscribes together, newest
 * first, 50 a page. A flow's message is a message here, not a step too, so a
 * page can hold fewer.
 */
export async function readTimeline(
  env: Bindings,
  productId: string,
  anyId: string,
  before: string | undefined,
) {
  const userId = await currentUserId(env, productId, anyId)
  // `<ms>.<type>.<id>`: at the same time a message comes above its event.
  const cursor =
    before == null
      ? null
      : new RegExp(
          `^(\\d{1,16})\\.(${timelineTypes.join('|')})\\.(.+)$`,
          's',
        ).exec(before)
  if (before != null && cursor == null) throw invalidBefore()
  const perPage = limits.timelinePerPage
  const unsubscribed = await listSuppressions(env, productId, userId)
  const { results } = await env.DB.prepare(
    `SELECT type, at, id, source FROM (
       SELECT 'event' AS type, received_at AS at, event_id AS id, NULL AS source
         FROM events WHERE product_id = ?1 AND user_id = ?2
       UNION ALL
       SELECT 'message', created_at, id, NULL
         FROM deliveries WHERE product_id = ?1 AND user_id = ?2 AND ${isMessage}
       UNION ALL
       -- Once for its start and once for its end. D1 takes at most five of these parts.
       SELECT t.value, CASE t.value WHEN 'flow_in' THEN r.created_at ELSE r.updated_at END, r.id, NULL
         FROM flow_runs r, json_each('["flow_in","run_over"]') t
         WHERE r.product_id = ?1 AND r.user_id = ?2 AND (t.value = 'flow_in' OR r.status <> 'active')
       UNION ALL
       -- The steps of one move have one time, and were written in their order. Two
       -- parts in one, for that limit.
       SELECT * FROM (
         SELECT 'flow_step', created_at, printf('%016d', rowid), NULL
           FROM flow_run_steps WHERE product_id = ?1 AND user_id = ?2
         UNION ALL
         SELECT 'held_out', created_at, id, NULL
           FROM flow_holdouts WHERE product_id = ?1 AND user_id = ?2
       )
       UNION ALL
       SELECT 'unsubscribe', json_extract(value, '$.createdAt'), json_extract(value, '$.medium'), json_extract(value, '$.source')
         FROM json_each(?3)
     )
     WHERE ?4 IS NULL OR (at, type, id) < (?4, ?5, ?6)
     ORDER BY at DESC, type DESC, id DESC LIMIT ?7`,
  )
    .bind(
      productId,
      userId,
      JSON.stringify(unsubscribed),
      cursor ? Number(cursor[1]) : null,
      cursor?.[2] ?? null,
      cursor?.[3] ?? null,
      perPage + 1,
    )
    .all<TimelineRow>()
  const page = results.slice(0, perPage)
  const idsOf = (type: TimelineRow['type']) =>
    page.filter((row) => row.type === type).map((row) => row.id)
  const sensitive = await readSensitive(env, productId)
  const [eventRows, messageRows, flowItemOf] = await Promise.all([
    getDb(env)
      .select()
      .from(events)
      .where(
        and(
          eq(events.productId, productId),
          inArray(events.eventId, idsOf('event')),
        ),
      )
      .then((rows) => eventsJson(env, productId, rows)),
    joinedSelect(env).where(
      and(
        // `+`: by its id each. An index on `product_id` reads every message of the product.
        sql`+${deliveries.productId} = ${productId}`,
        inArray(deliveries.id, idsOf('message')),
      ),
    ),
    flowItems(env, productId, page, sensitive),
  ])
  const eventOf = new Map(eventRows.map((row) => [row.event_id, row]))
  const messageOf = new Map(
    messageRows.map((row) => [row.delivery.id, deliveryJson(row, sensitive)]),
  )
  const items = page.flatMap((row): TimelineItem[] => {
    const at = isoTime(row.at)
    const event = eventOf.get(row.id)
    const delivery = messageOf.get(row.id)
    if (row.type === 'event') return event ? [{ type: 'event', at, event }] : []
    if (row.type === 'message') {
      return delivery ? [{ type: 'message', at, delivery }] : []
    }
    const inFlow = flowItemOf.get(`${row.type}.${row.id}`)
    if (inFlow) return [inFlow]
    return row.source
      ? [
          {
            type: 'unsubscribe',
            at,
            medium: row.id,
            source: row.source,
            reach:
              unsubscribed.find(({ medium }) => medium === row.id)?.reach ??
              'everything',
          },
        ]
      : []
  })
  const last = page.at(-1)
  return {
    items,
    next_before:
      results.length > perPage && last
        ? `${last.at}.${last.type}.${last.id}`
        : null,
  }
}

/** Refuses a medium no channel kind declares. */
export function checkMedium(medium: string): void {
  if (listMediums().includes(medium)) return
  throw invalid(
    'medium',
    `The medium must be one of: ${listMediums().join(', ')}.`,
  )
}

export const reachQuery = z.object({
  reach: z
    .enum(reaches, { error: 'Send reach as marketing or everything.' })
    .optional(),
})

/**
 * Sets what a person gets on one medium, as their page does: nothing or no
 * marketing (`unsubscribed`, with its reach), or everything again. A person at
 * the screen sets exactly that, and without a reach stops everything. An agent
 * stops marketing unless it says more, and never takes back what was stopped.
 * After a complaint nothing goes out until they get everything again, so "no
 * marketing" is refused: it would change nothing.
 */
export async function setSubscription(
  env: Bindings,
  productId: string,
  actor: Actor,
  {
    userId: anyId,
    medium,
    reach,
  }: { userId: string; medium: string; reach?: Reach },
  action: 'unsubscribed' | 'resubscribed',
): Promise<void> {
  checkMedium(medium)
  const userId = await currentUserId(env, productId, anyId)
  const now = Date.now()
  const recipient = { productId, medium, userId }
  const db = getDb(env)
  const change = {
    productId,
    actor,
    action,
    target: 'user',
    userId,
    details: { medium },
    now,
  } as const
  const byAgent = actor.type === 'agent'
  const by = byAgent ? 'agent' : 'dashboard'
  if (action === 'unsubscribed') {
    const wanted = reach ?? (byAgent ? 'marketing' : 'everything')
    const told = toldReach(env, wanted)
    const unsubscribed = {
      ...change,
      details: { medium, ...(told === 'marketing' ? { reach: told } : {}) },
    }
    if (byAgent) {
      await db.batch([
        ...(await suppress(env, recipient, by, wanted, now)),
        recordChange(env, unsubscribed),
      ])
      return
    }
    if (wanted === 'marketing' && (await hasComplaint(env, recipient))) {
      throw new Refusal(
        409,
        'complained',
        'Somebody at this address marked a message as spam, so nothing goes to it. Only "Gets everything" takes that back.',
      )
    }
    const { changed, statements } = await setReach(env, recipient, wanted, now)
    await db.batch([recordChange(env, unsubscribed, changed), ...statements])
    return
  }
  // Two rows may go, so the log is asked first whether there is one.
  await db.batch([
    recordChange(env, change, await hasUnsubscribed(env, recipient)),
    ...(await unsuppress(env, recipient, by, now)),
  ])
}

/**
 * Lets messages go again to the address a person has now, after it bounced.
 * Its own step: `setSubscription` never does it.
 */
export async function allowBounced(
  env: Bindings,
  productId: string,
  actor: Actor,
  { userId: anyId, medium }: { userId: string; medium: string },
): Promise<void> {
  checkMedium(medium)
  const userId = await currentUserId(env, productId, anyId)
  const adapter = addressKind(medium)
  if (!adapter) return
  const now = Date.now()
  const recipient = { productId, medium, userId }
  const { changed, statements } = await allowAddress(
    env,
    recipient,
    adapter,
    now,
  )
  await getDb(env).batch([
    recordChange(
      env,
      {
        productId,
        actor,
        action: 'allowed',
        target: 'user',
        userId,
        details: { medium },
        now,
      },
      changed,
    ),
    ...statements,
  ])
}

/** Removes the person's profile, events and deliveries, like `DELETE /v1/users/:user_id`. */
export function deletePerson(
  env: Bindings,
  productId: string,
  actor: Actor,
  userId: string,
) {
  return deleteUser(env, productId, userId, actor)
}
