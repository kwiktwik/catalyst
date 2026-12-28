import { and, eq, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { channelTries, deliveries } from '../db/schema'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { previewOn } from '../preview'
import { publishDeliveries } from './flow-runs'

/**
 * The pace of a channel (docs/CHANNELS.md, "Pace"): at most so many tries in
 * one minute, and in 24 hours. What is over it waits in the channel's line:
 * `scheduled` without a `due_at`, so no other claim takes it, `/health` does
 * not call it late, and a Worker that does not know the line leaves it alone.
 *
 * Two places keep the pace. `dispatch` takes a place for every try in the write
 * that starts it (`takePlace`), so two consumers cannot take the last one
 * together. The cron puts what is due in the line and lets go of as many as
 * there are places (`tickPace`). Letting go promises nothing: a message that
 * finds no place in `dispatch` goes back in the line.
 *
 * The switch `channel_pace` only says who may set one. A stored pace holds.
 */

export type Pace = { perMinute: number | null; perDay: number | null }

export type ChannelPace = {
  id: string
  product_id: string
  pace_per_minute: number | null
  pace_per_day: number | null
}

export const paceOf = (row: ChannelPace): Pace | null =>
  row.pace_per_minute === null && row.pace_per_day === null
    ? null
    : { perMinute: row.pace_per_minute, perDay: row.pace_per_day }

const minuteMs = 60_000
/** The 24 hours are counted in pieces this long. */
const pieceMs = 10 * minuteMs
const dayMs = 24 * 60 * minuteMs

/** In a line, or let go of it and on its way. The condition of the indexes `deliveries_paced…`. */
const paced = (d: string) =>
  `${d}.paced_on IS NOT NULL AND ${d}.status IN ('scheduled', 'queued')`

/**
 * What a write sets when a message leaves the line without going out: how long
 * it waited is kept, for the next time. `?` is the parameter of now.
 */
export const leaveLine = (now: string) =>
  `paced_ms = CASE WHEN paced_since IS NULL THEN paced_ms ELSE ${now} - paced_since END,
   paced_since = NULL, paced_on = NULL`

/** What a write sets when a message goes out: a later try waits anew. */
export const clearLine =
  'paced_on = NULL, paced_from = NULL, paced_since = NULL, paced_ms = NULL'

/** What a write sets when a message comes in the line, or back in it. */
const enterLine = (now: string) =>
  `status = 'scheduled', due_at = NULL, lease_until = NULL, updated_at = ${now},
   paced_from = coalesce(paced_from, due_at, ${now}),
   paced_since = coalesce(paced_since, ${now} - coalesce(paced_ms, 0)), paced_ms = NULL`

/** The limits of a pace, each with the pieces of time that count for it now. */
function countsOf(pace: Pace, now: number) {
  const minute = Math.floor(now / minuteMs) * minuteMs
  const piece = Math.floor(now / pieceMs) * pieceMs
  return [
    { max: pace.perMinute, span: minuteMs, start: minute, since: minute },
    // A piece that is partly older than 24 hours still counts whole.
    {
      max: pace.perDay,
      span: pieceMs,
      start: piece,
      since: now - dayMs - pieceMs + 1,
    },
  ].filter((one): one is typeof one & { max: number } => one.max !== null)
}

const triesSince = `(SELECT coalesce(sum(t.tries), 0) FROM channel_tries t
  WHERE t.product_id = p.product_id AND t.channel_id = p.channel_id
    AND t.span = m.value->>'span' AND t.start >= m.value->>'since')`

/**
 * The condition of a write that starts a try: a place is left. A message the
 * cron let go of had its turn. Any other also leaves the places of those that
 * are on their way, and waits when somebody in the line comes before it.
 */
export function placeLeft(
  env: Bindings,
  channel: { id: string; product_id: string },
  pace: Pace,
  message: { transactional: boolean; time: number; hadItsTurn: boolean },
  now: number,
  /** The number of the first free parameter; `values` fills them in order. */
  first: number,
): { sql: string; values: (string | number)[] } {
  const [id, product, counts, time] = [0, 1, 2, 3].map((n) => `?${first + n}`)
  const kind = message.transactional ? 1 : 0
  const line = `SELECT 1 FROM deliveries l WHERE ${paced('l')} AND l.paced_on = ${id}
    AND l.status = 'scheduled' ${previewOn(env, 'flows') ? '' : 'AND l.flow_run_id IS NULL'}`
  const free = (alsoTaken: string) => `NOT EXISTS (
    SELECT 1 FROM (SELECT ${id} AS channel_id, ${product} AS product_id) p, json_each(${counts}) m
    WHERE ${triesSince} + ${alsoTaken} >= m.value->>'max'
  )`
  const values = [
    channel.id,
    channel.product_id,
    JSON.stringify(countsOf(pace, now)),
  ]
  if (message.hadItsTurn) return { sql: free('0'), values }
  const onTheirWay = `(SELECT count(*) FROM deliveries l
    WHERE ${paced('l')} AND l.paced_on = ${id} AND l.status = 'queued'
      ${kind === 1 ? 'AND l.transactional = 1' : ''})`
  return {
    sql: `${free(onTheirWay)}
      AND NOT EXISTS (${line} AND l.transactional = ${kind} AND l.paced_from < ${time})
      ${kind === 1 ? '' : `AND NOT EXISTS (${line} AND l.transactional = 1)`}`,
    values: [...values, message.time],
  }
}

/** Takes the place, right after that write in one batch: nothing when it changed nothing. */
export function takePlace(
  env: Bindings,
  channel: { id: string; product_id: string },
  pace: Pace,
  now: number,
): D1PreparedStatement[] {
  return countsOf(pace, now).map(({ span, start }) =>
    env.DB.prepare(
      `INSERT INTO channel_tries (product_id, channel_id, span, start, tries)
       SELECT ?1, ?2, ?3, ?4, 1 WHERE changes() > 0
       ON CONFLICT (product_id, channel_id, span, start) DO UPDATE SET tries = tries + 1`,
    ).bind(channel.product_id, channel.id, span, start),
  )
}

/** Puts a claimed message in the line; it was no attempt. `null` when its flow was stopped meanwhile. */
export function toLine(
  env: Bindings,
  deliveryId: string,
  channelId: string,
  transactional: number,
  now: number,
): Promise<{ id: string } | null> {
  return env.DB.prepare(
    `UPDATE deliveries SET ${enterLine('?3')}, paced_on = ?2, channel_id = ?2,
       attempts = attempts - 1, transactional = ?4
     WHERE id = ?1 AND status = 'sending' AND stopped_as IS NULL
     RETURNING id`,
  )
    .bind(deliveryId, channelId, now, transactional)
    .first<{ id: string }>()
}

/**
 * The 24 hours before a channel gets its limit per day, from what it sent. Only
 * when it had none: from then on every try is counted.
 */
export function countTheDay(
  env: Bindings,
  channel: { id: string; productId: string },
  now: number,
) {
  const { id, productId } = channel
  const db = getDb(env)
  return [
    db
      .delete(channelTries)
      .where(
        and(
          eq(channelTries.productId, productId),
          eq(channelTries.channelId, id),
          eq(channelTries.span, pieceMs),
        ),
      ),
    // Every column, in the order of the schema.
    db.insert(channelTries).select(sql`
      SELECT ${productId}, ${id}, ${pieceMs}, piece, count(*) FROM (
        SELECT sent_at - sent_at % ${pieceMs} AS piece FROM deliveries
        WHERE product_id = ${productId} AND channel_id = ${id}
          AND sent_at IS NOT NULL AND sent_at > ${now - dayMs}
      ) GROUP BY piece`),
  ] as const
}

const waitsWithoutTime = (ruleId: string) => sql`rule_id = ${ruleId}
  AND flow_run_id IS NULL AND status IN ('scheduled', 'queued', 'sending')
  AND +status = 'scheduled' AND due_at IS NULL`

/** After a rule got another channel: what waited for the pace of the old one is due, and finds its way anew. */
export function leaveOldLine(env: Bindings, ruleId: string, now: number) {
  return getDb(env)
    .update(deliveries)
    .set({
      dueAt: now,
      pacedMs: sql`${now} - paced_since`,
      pacedSince: null,
      pacedOn: null,
    })
    .where(
      sql`${waitsWithoutTime(ruleId)}
        AND paced_on <> (SELECT r.channel_id FROM rules r WHERE r.id = ${ruleId})`,
    )
}

/**
 * After a rule was turned off or deleted: the time of what waits here has come
 * while the rule was off, so it ends now, and holds nobody up.
 */
export function endWaiting(env: Bindings, ruleId: string, now: number) {
  return getDb(env)
    .update(deliveries)
    .set({
      status: 'skipped',
      reason: 'rule_off',
      lastError: null,
      updatedAt: now,
    })
    .where(
      sql`${waitsWithoutTime(ruleId)} AND EXISTS (
        SELECT 1 FROM rules r
        WHERE r.id = ${ruleId} AND (r.enabled = 0 OR r.deleted_at IS NOT NULL)
      )`,
    )
}

/** Everything that is due on a channel with a pace goes in its line, so the line knows who is first. */
async function lineUp(
  env: Bindings,
  channelIds: string[],
  now: number,
): Promise<void> {
  const { linePage, linePerTick } = limits.pace
  for (let moved = 0; moved < linePerTick; moved += linePage) {
    // A rule's message goes through the channel its rule has now. One of a rule
    // that is off, or of a flow that was stopped, waits for nothing: the claim
    // takes it, and it ends. One that is paused is held for that (`pause.ts`).
    const { meta } = await env.DB.prepare(
      `WITH due AS MATERIALIZED (
         SELECT d.id, coalesce(r.channel_id, d.channel_id) AS channel_id
         FROM deliveries d INDEXED BY deliveries_status_due
         LEFT JOIN rules r ON r.id = d.rule_id
         LEFT JOIN flows f ON f.id = d.rule_id
         WHERE d.status = 'scheduled' AND d.due_at <= ?1 AND d.stopped_as IS NULL
           AND CASE WHEN d.flow_run_id IS NULL THEN r.enabled = 1 AND r.deleted_at IS NULL ELSE ?4 END
           AND coalesce(r.paused_at, f.paused_at) IS NULL
           AND coalesce(r.channel_id, d.channel_id) IN (SELECT value FROM json_each(?2))
         ORDER BY d.due_at LIMIT ?3
       )
       UPDATE deliveries SET ${enterLine('?1')},
         paced_on = (SELECT due.channel_id FROM due WHERE due.id = deliveries.id)
       WHERE +status = 'scheduled' AND id IN (SELECT id FROM due)`,
    )
      .bind(
        now,
        JSON.stringify(channelIds),
        linePage,
        previewOn(env, 'flows') ? 1 : 0,
      )
      .run()
    if (meta.changes < linePage) return
  }
}

/** Lets go of up to `most` messages of one line, transactional ones first, each kind by its time. */
async function letGo(
  env: Bindings,
  channelId: string,
  most: number,
  now: number,
): Promise<number> {
  let gone = 0
  let transactional = 1
  while (gone < most) {
    const size = Math.min(limits.dueRowsPerPage, most - gone)
    const { results } = await env.DB.prepare(
      `UPDATE deliveries SET status = 'queued', due_at = ?1, lease_until = ?2, updated_at = ?1
       WHERE +status = 'scheduled' AND id IN (
         SELECT l.id FROM deliveries l INDEXED BY deliveries_paced
         WHERE ${paced('l')} AND l.paced_on = ?3 AND l.status = 'scheduled' AND l.transactional = ?4
           AND (l.flow_run_id IS NULL OR ?6)
         ORDER BY l.paced_from LIMIT ?5
       )
       RETURNING id, paced_from`,
    )
      .bind(
        now,
        now + limits.leaseQueuedMs,
        channelId,
        transactional,
        size,
        previewOn(env, 'flows') ? 1 : 0,
      )
      .all<{ id: string; paced_from: number }>()
    await publishDeliveries(
      env,
      results.sort((a, b) => a.paced_from - b.paced_from).map((row) => row.id),
    )
    gone += results.length
    if (results.length === size) continue
    if (transactional === 0) break
    transactional = 0
  }
  return gone
}

/**
 * The cron's part, before it claims what is due. Without a pace anywhere, and
 * nobody left in a line, it is one read. Returns how many messages it published.
 */
export async function tickPace(env: Bindings, now: number): Promise<number> {
  const [found, lines] = await env.DB.batch<ChannelPace>([
    env.DB.prepare(
      `SELECT id, product_id, pace_per_minute, pace_per_day FROM channels
       WHERE (pace_per_minute IS NOT NULL OR pace_per_day IS NOT NULL) AND deleted_at IS NULL`,
    ),
    // From one channel to the next through the index, not through every message.
    env.DB.prepare(
      `WITH RECURSIVE lines(id) AS (
         SELECT min(l.paced_on) FROM deliveries l WHERE ${paced('l')}
         UNION ALL
         SELECT (SELECT min(l.paced_on) FROM deliveries l WHERE ${paced('l')} AND l.paced_on > lines.id)
         FROM lines WHERE lines.id IS NOT NULL
       )
       SELECT id FROM lines WHERE id IS NOT NULL`,
    ),
  ])
  const channels = new Map(found?.results.map((row) => [row.id, row]))
  if (channels.size > 0) await lineUp(env, [...channels.keys()], now)
  const inLine = new Set([
    ...channels.keys(),
    ...(lines?.results.map((row) => row.id) ?? []),
  ])
  if (inLine.size === 0) return 0

  await env.DB.prepare(
    `UPDATE deliveries SET status = 'skipped', reason = 'held_too_long', last_error = 'pace', updated_at = ?1
     WHERE paced_on IS NOT NULL AND status IN ('scheduled', 'queued') AND paced_since <= ?2
       AND +status = 'scheduled' AND (flow_run_id IS NULL OR ?3)`,
  )
    .bind(now, now - limits.pace.waitMs, previewOn(env, 'flows') ? 1 : 0)
    .run()

  let published = 0
  for (const id of inLine) {
    const channel = channels.get(id)
    const pace = channel ? paceOf(channel) : null
    // Its pace or the channel itself was taken away: nothing to wait for.
    const places =
      channel && pace
        ? await placesLeft(env, channel, pace, now)
        : limits.dueRowsPerTick
    published += await letGo(
      env,
      id,
      Math.min(places, limits.dueRowsPerTick),
      now,
    )
  }
  return published
}

/** How many tries may start now, without those that were let go already. */
async function placesLeft(
  env: Bindings,
  channel: ChannelPace,
  pace: Pace,
  now: number,
): Promise<number> {
  const left = await env.DB.prepare(
    `SELECT min(m.value->>'max' - ${triesSince}) - (
       SELECT count(*) FROM deliveries l
       WHERE ${paced('l')} AND l.paced_on = ?1 AND l.status = 'queued'
     ) AS n
     FROM (SELECT ?1 AS channel_id, ?2 AS product_id) p, json_each(?3) m`,
  )
    .bind(channel.id, channel.product_id, JSON.stringify(countsOf(pace, now)))
    .first<number>('n')
  return Math.max(0, left ?? 0)
}
