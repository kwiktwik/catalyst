import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits, productRetention, retention } from '../limits'
import { oldOfProduct, stepsOf } from '../pipeline/prune'
import { type Actor, recordChange } from './changes'
import { invalid, Refusal } from './refusal'

/**
 * For how long one product keeps its events and messages (docs/RETENTION.md,
 * "Fewer days for one product"). Fewer days delete rows for good, so a person
 * saves them with the number of rows in view, and no agent can.
 */

const dayMs = 24 * 60 * 60 * 1000

async function ownDays(env: Bindings, productId: string) {
  const [row] = await getDb(env)
    .select({
      eventDays: products.eventDays,
      messageDays: products.messageDays,
    })
    .from(products)
    .where(eq(products.id, productId))
  return row ?? { eventDays: null, messageDays: null }
}

/** `event_days` and `message_days` are what counts; `own` is what this product set, `null` where it did not. */
export async function readRetention(env: Bindings, productId: string) {
  const own = await ownDays(env, productId)
  const most = retention(env)
  const { eventDays, deliveryDays } = productRetention(env, own)
  return {
    event_days: eventDays,
    message_days: deliveryDays,
    own: { event_days: own.eventDays, message_days: own.messageDays },
    /** The deployment's days, for every product: nobody can keep more. */
    most: { event_days: most.eventDays, message_days: most.deliveryDays },
    least: limits.minRetentionDays,
  }
}

const days = z
  .number({ error: 'Enter the days as a whole number.' })
  .int({ error: 'Enter the days as a whole number.' })
  .nullable()

const removes = z.object({
  events: z.number(),
  messages: z.number(),
  flow_rows: z.number(),
})

export const daysBody = z.object({
  /** `null`: as long as the deployment does. */
  event_days: days,
  message_days: days,
  removes: z.object(removes.shape, {
    error: 'Send "removes" as you read it for these days.',
  }),
})

const queryDays = z
  .string()
  .max(20)
  .optional()
  // What is no number is refused below, with the days there are.
  .transform((text) => (text ? Number(text) : null))

export const daysQuery = z.object({
  event_days: queryDays,
  message_days: queryDays,
})

type Days = { event_days: number | null; message_days: number | null }

/** Refuses more days than the deployment keeps, and fewer than anything looks back. */
function checkDays(env: Bindings, wanted: Days) {
  const { eventDays, deliveryDays } = retention(env)
  const least = limits.minRetentionDays
  const check = (field: keyof Days, what: string, most: number) => {
    const value = wanted[field]
    if (value === null) return
    if (Number.isInteger(value) && value >= least && value <= most) return
    throw invalid(
      field,
      least === most
        ? `Leave this empty: this Catalyst keeps ${what} for ${most} days, and that is the least there is.`
        : `Keep ${what} for ${least} to ${most} days, or leave this empty for ${most}.`,
    )
  }
  check('event_days', 'events', eventDays)
  check('message_days', 'messages', deliveryDays)
}

/** When the nightly prune runs next, after `now`. */
export function nextPruneAt(now: number): number {
  const at = new Date(now).setUTCHours(limits.pruneHourUtc, 0, 0, 0)
  return at > now ? at : at + dayMs
}

/**
 * The rows of this product the next nightly prune would remove with these days,
 * also those it removes anyway. What is that old then is that old now, so the
 * numbers hold until it runs. Above `counted_to` they are not counted on: it
 * removes no more than that from a table in one night.
 */
export async function removedBy(
  env: Bindings,
  productId: string,
  wanted: Days,
  now = Date.now(),
) {
  checkDays(env, wanted)
  const { eventDays, deliveryDays } = productRetention(env, {
    eventDays: wanted.event_days,
    messageDays: wanted.message_days,
  })
  const at = nextPruneAt(now)
  const most = limits.pruneRowsPerTable
  const events = at - eventDays * dayMs
  const messages = at - deliveryDays * dayMs
  const count = (select: string, ...values: unknown[]) =>
    env.DB.prepare(`SELECT count(*) AS n FROM (${select} LIMIT ?1)`).bind(
      most + 1,
      ...values,
    )
  const runs = `${oldOfProduct.runs} UNION ${oldOfProduct.runsOfEvents}`
  const counted = await env.DB.batch<{ n: number }>([
    count(oldOfProduct.events, events, productId),
    count(oldOfProduct.deliveries, messages, productId),
    count(runs, messages, productId, events),
    count(stepsOf(runs), messages, productId, events),
    count(oldOfProduct.holdouts, messages, productId),
  ])
  const n = (index: number) => counted[index]?.results[0]?.n ?? 0
  return {
    removes: {
      events: n(0),
      messages: n(1),
      /** Who went through a flow, their steps, and whom it held out. */
      flow_rows: n(2) + n(3) + n(4),
    },
    counted_to: most,
    at: isoTime(at),
  }
}

export async function setRetention(
  env: Bindings,
  productId: string,
  actor: Actor,
  { event_days, message_days, removes: seen }: z.output<typeof daysBody>,
) {
  const wanted = { event_days, message_days }
  const found = await removedBy(env, productId, wanted)
  const same = (Object.keys(seen) as (keyof typeof seen)[]).every(
    (key) => seen[key] === found.removes[key],
  )
  if (!same) {
    throw new Refusal(
      409,
      'count_changed',
      'The number of rows this removes has changed, so nothing was saved. Look at the new number and save again.',
      found,
    )
  }
  const now = Date.now()
  const db = getDb(env)
  const kept = productRetention(env, {
    eventDays: event_days,
    messageDays: message_days,
  })
  await db.batch([
    db
      .update(products)
      .set({ eventDays: event_days, messageDays: message_days, updatedAt: now })
      .where(
        sql`${products.id} = ${productId} AND (${products.eventDays} IS NOT ${event_days} OR ${products.messageDays} IS NOT ${message_days})`,
      ),
    recordChange(env, {
      productId,
      actor,
      action: 'edited',
      target: 'product',
      targetId: productId,
      details: {
        fields: ['retention'],
        event_days: kept.eventDays,
        message_days: kept.deliveryDays,
      },
      now,
    }),
  ])
  return readRetention(env, productId)
}
