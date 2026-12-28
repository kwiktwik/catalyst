import { sql } from 'drizzle-orm'
import { addressKind, addressOf, addressSpelling } from '../addresses'
import { listMediums } from '../channels'
import { plain } from '../db/client'
import type { Reach } from '../db/schema'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { isMessage } from '../pipeline/converted'
import { moveRows, publishMerges } from '../pipeline/merge'
import { previewOn } from '../preview'
import { parseObject } from '../rule-check'
import {
  joinSuppressions,
  listSuppressions,
  type Statement,
  subscriptionEvent,
} from '../suppressions'
import { type Actor, recordChange } from './changes'
import { invalid, notFound, Refusal } from './refusal'

/**
 * "A is the same person as B" (docs/MERGE.md). Afterwards there is one person,
 * B: what A had is theirs, and whatever still comes in for A is stored for B.
 * It cannot be undone.
 *
 * What decides about messages moves in one batch: the profile, unsubscribes,
 * the places in flows and the messages that wait. Events and messages that are
 * over follow page by page (`pipeline/merge.ts`).
 */

type Pair = { from: string; into: string }

/** Where the two ids stand now. `into` is followed to the person it is part of. */
async function readPair(env: Bindings, productId: string, wanted: Pair) {
  const { results } = await env.DB.prepare(
    `SELECT id, user_id, into_user_id, finished_at FROM user_merges
     WHERE product_id = ?1 AND user_id IN (?2, ?3)`,
  )
    .bind(productId, wanted.from, wanted.into)
    .all<{
      id: string
      user_id: string
      into_user_id: string
      finished_at: number | null
    }>()
  const mergeOf = (userId: string) =>
    results.find((row) => row.user_id === userId)
  const into = mergeOf(wanted.into)?.into_user_id ?? wanted.into
  const before = mergeOf(wanted.from)
  if (wanted.from === wanted.into) {
    throw invalid('into_user_id', 'Send two different user ids.')
  }
  if (into === wanted.from) {
    throw new Refusal(
      409,
      'merge_loop',
      `${wanted.into} was merged into ${wanted.from} before, so they are one person already, with the user id ${wanted.from}.`,
    )
  }
  if (before && before.into_user_id !== into) {
    throw new Refusal(
      409,
      'already_merged',
      `${wanted.from} was merged into ${before.into_user_id} before. To join them all, merge ${before.into_user_id} into ${wanted.into}.`,
    )
  }
  return { from: wanted.from, into, before: before ?? null }
}

/** Whether there is anything of a person with this id. */
export async function personExists(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<boolean> {
  const found = await env.DB.prepare(
    `SELECT 1 FROM profiles WHERE product_id = ?1 AND user_id = ?2
     UNION ALL SELECT 1 FROM events WHERE product_id = ?1 AND user_id = ?2
     UNION ALL SELECT 1 FROM deliveries WHERE product_id = ?1 AND user_id = ?2
     UNION ALL SELECT 1 FROM suppressions WHERE product_id = ?1 AND user_id = ?2
     LIMIT 1`,
  )
    .bind(productId, userId)
    .first()
  return found !== null
}

async function requireBoth(env: Bindings, productId: string, pair: Pair) {
  const [from, into] = await Promise.all([
    personExists(env, productId, pair.from),
    personExists(env, productId, pair.into),
  ])
  if (from && into) return
  throw notFound(
    `There is no person with the user id ${from ? pair.into : pair.from}.`,
  )
}

/** The traits of both, as they are stored: `null` for who has no profile. */
async function readTraits(env: Bindings, productId: string, pair: Pair) {
  const { results } = await env.DB.prepare(
    `SELECT user_id, traits, created_at FROM profiles
     WHERE product_id = ?1 AND user_id IN (?2, ?3)`,
  )
    .bind(productId, pair.from, pair.into)
    .all<{ user_id: string; traits: string; created_at: number }>()
  const of = (userId: string) =>
    results.find((row) => row.user_id === userId) ?? null
  return { from: of(pair.from), into: of(pair.into) }
}

const wider = (a: Reach | undefined, b: Reach | undefined) =>
  a !== undefined && (b === undefined || (a === 'everything' && a !== b))

/** The unsubscribes the merged person has because of A: B had none there, or a narrower one. */
async function unsubscribesThatMove(
  env: Bindings,
  productId: string,
  pair: Pair,
) {
  const [from, into] = await Promise.all([
    listSuppressions(env, productId, pair.from),
    listSuppressions(env, productId, pair.into),
  ])
  return from
    .filter(({ medium, reach }) =>
      wider(reach, into.find((row) => row.medium === medium)?.reach),
    )
    .map(({ medium, reach }) => ({ medium, reach }))
}

/** The active run `r` of A would be a second place of B in a flow that has everyone inside once. */
const secondPlace = (into: string) => `EXISTS (
    SELECT 1 FROM flow_runs b
    WHERE b.product_id = r.product_id AND b.user_id = ${into} AND b.flow_id = r.flow_id
      AND b.run_key = r.run_key AND b.status = 'active' AND 'once_at_a_time' IN (r.entry, b.entry)
  )`

/** What a merge would do now, for the person who decides it. It changes nothing. */
export async function previewMerge(
  env: Bindings,
  productId: string,
  wanted: Pair,
) {
  const { before, ...pair } = await readPair(env, productId, wanted)
  if (before) {
    throw new Refusal(
      409,
      'already_merged',
      `${pair.from} is part of ${pair.into} already.`,
    )
  }
  await requireBoth(env, productId, pair)
  const [traits, unsubscribed, counted, flows] = await Promise.all([
    readTraits(env, productId, pair),
    unsubscribesThatMove(env, productId, pair),
    env.DB.prepare(
      `SELECT
         (SELECT count(*) FROM events WHERE product_id = ?1 AND user_id = ?2) AS events,
         (SELECT count(*) FROM deliveries WHERE product_id = ?1 AND user_id = ?2 AND ${isMessage}) AS messages,
         (SELECT count(*) FROM deliveries WHERE product_id = ?1 AND user_id = ?2
            AND status IN ('scheduled', 'queued', 'sending')) AS waiting`,
    )
      .bind(productId, pair.from)
      .first<{ events: number; messages: number; waiting: number }>(),
    env.DB.prepare(
      `SELECT f.name, max(${secondPlace('?3')}) AS ends, min(${secondPlace('?3')}) AS all_end
       FROM flow_runs r JOIN flows f ON f.id = r.flow_id
       WHERE r.product_id = ?1 AND r.user_id = ?2 AND r.status = 'active' AND ?4
       GROUP BY f.id ORDER BY f.name, f.id`,
    )
      .bind(productId, pair.from, pair.into, previewOn(env, 'flows') ? 1 : 0)
      .all<{ name: string; ends: number; all_end: number }>(),
  ])
  const own = parseObject(traits.from?.traits)
  const kept = parseObject(traits.into?.traits)
  const has = (key: string) => Object.hasOwn(kept, key)
  const named = (keep: (flow: { ends: number; all_end: number }) => boolean) =>
    flows.results.filter(keep).map((flow) => flow.name)
  return {
    from_user_id: pair.from,
    into_user_id: pair.into,
    /** Names only: a value may be a sensitive one. */
    traits: {
      added: Object.keys(own).filter((key) => !has(key)),
      /** Both have it with another value, and A's goes. */
      dropped: Object.keys(own).filter(
        (key) =>
          has(key) && JSON.stringify(own[key]) !== JSON.stringify(kept[key]),
      ),
    },
    events: counted?.events ?? 0,
    messages: counted?.messages ?? 0,
    /** Of the messages, those that have not gone out yet. */
    waiting: counted?.waiting ?? 0,
    flows: {
      go_on: named((flow) => flow.all_end === 0),
      end: named((flow) => flow.ends === 1),
    },
    unsubscribed,
  }
}

export type MergePreview = Awaited<ReturnType<typeof previewMerge>>

export type Merged = {
  /** The person there is now. */
  user_id: string
  merged_user_id: string
  /** `false`: events and messages of the old id are still being moved. */
  finished: boolean
}

/** How often it reads the two again, when one of them changed in between. */
const tries = 5

/**
 * Merges `from` into `into`. The same call again changes nothing. `actor` is
 * who did it on a screen, `null` for the customer's own API call: that one may
 * name ids nobody has yet, because their events can still be on the queue.
 */
export async function mergePeople(
  env: Bindings,
  productId: string,
  actor: Actor | null,
  wanted: Pair,
): Promise<Merged> {
  for (let attempt = 0; attempt < tries; attempt++) {
    const { before, ...pair } = await readPair(env, productId, wanted)
    if (before) {
      return {
        user_id: pair.into,
        merged_user_id: pair.from,
        finished: before.finished_at !== null,
      }
    }
    if (actor) await requireBoth(env, productId, pair)
    const now = Date.now()
    const id = await join(env, productId, actor, pair, now)
    if (id === null) continue
    return {
      user_id: pair.into,
      merged_user_id: pair.from,
      finished: await moveNow(env, productId, id, pair.from, now),
    }
  }
  throw new Refusal(
    409,
    'busy',
    'One of the two people kept changing at this moment, so nothing was merged. Try again.',
  )
}

/**
 * The batch that makes them one person. Its first statement stores the merge,
 * only while both profiles are as they were read and neither id was merged
 * meanwhile; every other one asks whether it did. `null`: it did not.
 */
async function join(
  env: Bindings,
  productId: string,
  actor: Actor | null,
  pair: Pair,
  now: number,
): Promise<string | null> {
  const { from, into } = pair
  const id = `mrg_${crypto.randomUUID()}`
  const [traits, news] = await Promise.all([
    readTraits(env, productId, pair),
    actor ? unsubscribesThatMove(env, productId, pair) : [],
  ])
  const own = parseObject(traits.from?.traits)
  const kept = parseObject(traits.into?.traits)
  const merged = { ...own, ...kept }
  const mediums = await mediumsOf(env, productId, pair)

  // What the customer's server is told, asked before the rows change. Not for
  // its own call: it knows.
  const told: Statement[] = []
  for (const { medium, reach } of news) {
    told.push(
      ...(await subscriptionEvent(
        env,
        { productId, medium },
        'unsubscribed',
        'dashboard',
        { userIds: [into], address: spelled(medium, merged) },
        reach,
        now,
        sql`EXISTS (SELECT 1 FROM user_merges g WHERE g.id = ${id})`,
      )),
    )
  }

  const stored = 'EXISTS (SELECT 1 FROM user_merges g WHERE g.id = ?5)'
  /** `?1` is the product, `?2` A, `?3` B, `?4` now and `?5` the merge. */
  const write = (text: string, ...values: unknown[]) =>
    env.DB.prepare(text).bind(productId, from, into, now, id, ...values)
  const isStill = (user: string, read: string) =>
    `(SELECT p.traits FROM profiles p WHERE p.product_id = ?1 AND p.user_id = ${user}) IS ${read}`
  const [first] = await env.DB.batch([
    // Its first pages move in this call, so the cron waits a while.
    write(
      `INSERT INTO user_merges (id, product_id, user_id, into_user_id, merged_at, lease_until)
       SELECT ?5, ?1, ?2, ?3, ?4, ?6
       WHERE ${isStill('?2', '?7')} AND ${isStill('?3', '?8')}
         AND NOT EXISTS (SELECT 1 FROM user_merges g WHERE g.product_id = ?1 AND g.user_id IN (?2, ?3))`,
      now + limits.merge.leaseMs,
      traits.from?.traits ?? null,
      traits.into?.traits ?? null,
    ),
    // Whoever was merged into A before is part of B now, so one look finds it.
    write(
      `UPDATE user_merges SET into_user_id = ?3, merged_at = ?4
       WHERE product_id = ?1 AND into_user_id = ?2 AND ${stored}`,
    ),
    ...told.map((statement) =>
      plain(env, statement as unknown as Parameters<typeof plain>[1]),
    ),
    ...mediums.flatMap((medium) =>
      joinSuppressions(
        env,
        { productId, medium, from, into, mergeId: id },
        {
          from: spelled(medium, own),
          into: spelled(medium, kept),
          merged: spelled(medium, merged),
        },
      ),
    ),
    ...(traits.from
      ? [
          write(
            `INSERT INTO profiles (product_id, user_id, traits, created_at, updated_at)
             SELECT ?1, ?3, ?6, p.created_at, ?4 FROM profiles p
             WHERE p.product_id = ?1 AND p.user_id = ?2 AND ${stored}
             ON CONFLICT (product_id, user_id) DO UPDATE SET traits = excluded.traits,
               created_at = min(created_at, excluded.created_at), updated_at = excluded.updated_at`,
            JSON.stringify(merged),
          ),
          write(
            `DELETE FROM profiles WHERE product_id = ?1 AND user_id = ?2 AND ${stored}`,
          ),
        ]
      : []),
    // B's own place in a flow stays, and A's goes on as B's where B has none.
    write(
      `UPDATE flow_runs AS r SET status = 'ended', exit_reason = 'merged', step_id = NULL,
         due_at = NULL, lease_until = NULL, updated_at = ?4
       WHERE r.product_id = ?1 AND r.user_id = ?2 AND r.status = 'active'
         AND ${secondPlace('?3')} AND ${stored}`,
    ),
    write(
      `UPDATE flow_runs SET user_id = ?3
       WHERE product_id = ?1 AND user_id = ?2 AND status = 'active' AND ${stored}`,
    ),
    write(
      `UPDATE deliveries SET user_id = ?3, merged = 1
       WHERE product_id = ?1 AND user_id = ?2 AND status IN ('scheduled', 'queued', 'sending') AND ${stored}`,
    ),
    ...(actor
      ? [
          plain(
            env,
            recordChange(
              env,
              {
                productId,
                actor,
                action: 'merged',
                target: 'user',
                userId: into,
                details: { merged_user_id: from },
                now,
              },
              sql`EXISTS (SELECT 1 FROM user_merges g WHERE g.id = ${id})`,
            ),
          ),
        ]
      : []),
  ])
  return (first?.meta.changes ?? 0) > 0 ? id : null
}

/** The address these traits have on a medium, in its one spelling. */
function spelled(
  medium: string,
  traits: Record<string, unknown>,
): string | null {
  const adapter = addressKind(medium)
  const to = adapter?.recipientTrait
    ? addressOf(traits, adapter.recipientTrait)
    : null
  return adapter && to !== null ? addressSpelling(adapter, to) : null
}

/** The mediums people have an address on, and any other one A has a row for. */
async function mediumsOf(env: Bindings, productId: string, pair: Pair) {
  const { results } = await env.DB.prepare(
    `SELECT medium FROM suppressions WHERE product_id = ?1 AND user_id = ?2
     UNION SELECT medium FROM provider_resumes WHERE product_id = ?1 AND user_id = ?2`,
  )
    .bind(productId, pair.from)
    .all<{ medium: string }>()
  return [
    ...new Set([
      ...listMediums({ perUser: true }),
      ...results.map((row) => row.medium),
    ]),
  ]
}

/** Moves the rest within the call when it is not too much, else hands it to the queue. */
async function moveNow(
  env: Bindings,
  productId: string,
  id: string,
  from: string,
  now: number,
): Promise<boolean> {
  const { eventsInCall, pagesInCall } = limits.merge
  // The merge is stored, so nothing here may fail the call: the cron goes on.
  try {
    const events = await env.DB.prepare(
      `SELECT count(*) AS n FROM (
         SELECT 1 FROM events WHERE product_id = ?1 AND user_id = ?2 LIMIT ?3)`,
    )
      .bind(productId, from, eventsInCall + 1)
      .first<number>('n')
    if (
      (events ?? 0) <= eventsInCall &&
      (await moveRows(env, id, pagesInCall, now))
    ) {
      return true
    }
    await publishMerges(env, [id])
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'merge_put_off',
        merge_id: id,
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
  return false
}
