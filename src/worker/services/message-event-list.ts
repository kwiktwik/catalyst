import { z } from 'zod'
import type { Bindings } from '../env'
import { limits } from '../limits'
import {
  type EventRow,
  payloadColumns,
  payloadOf,
} from '../pipeline/message-events'
import { invalid, invalidBefore, Refusal, timeCursor } from './refusal'

/**
 * Message events once more, for a customer's server that was down or lost some
 * (docs/MESSAGE_EVENTS.md, "Read them again"). They come in the order they were
 * stored, not in the order they happened, so one that is stored late comes after
 * every cursor that was given out before.
 */

export const messageEventListQuery = z.object({
  since: z.string().optional(),
  after: z.string().optional(),
  limit: z.string().optional(),
})

const { keptDays, listPage } = limits.messageEvents
const isoWithZone = z.iso.datetime({ offset: true })

/** Where the list goes on: behind this moment and this row. */
function startOf({
  since,
  after,
}: z.output<typeof messageEventListQuery>): [number, number] {
  if ((since === undefined) === (after === undefined)) {
    throw new Refusal(
      400,
      'invalid_query',
      'Send "since", a time, for the first page, or "after", the "next_after" of the page before, and not both.',
    )
  }
  if (since !== undefined) {
    if (!isoWithZone.safeParse(since).success) {
      throw invalid(
        'since',
        '"since" must be an ISO 8601 time, like 2026-12-19T08:30:00.000Z. In a URL a "+" is written %2B.',
      )
    }
    return [Date.parse(since), 0]
  }
  const [storedAt, seq] = timeCursor(after, 'after') ?? [0, '']
  if (!/^\d{1,16}$/.test(seq)) throw invalidBefore('after')
  return [storedAt, Number(seq)]
}

function sizeOf(limit: string | undefined): number {
  if (limit === undefined) return listPage
  const size = /^\d{1,3}$/.test(limit) ? Number(limit) : 0
  if (size >= 1 && size <= listPage) return size
  throw invalid(
    'limit',
    `"limit" must be a whole number from 1 to ${listPage}.`,
  )
}

export async function listMessageEvents(
  env: Bindings,
  productId: string,
  query: z.output<typeof messageEventListQuery>,
  now: number,
) {
  const [storedAt, seq] = startOf(query)
  const size = sizeOf(query.limit)
  const [urls, page] = await env.DB.batch([
    env.DB.prepare(
      'SELECT 1 FROM message_event_urls WHERE product_id = ?1',
    ).bind(productId),
    env.DB.prepare(
      `SELECT seq, stored_at, ${payloadColumns} FROM message_event_log
       WHERE product_id = ?1 AND stored_at >= max(?2, ?4) AND (stored_at > ?2 OR seq > ?3)
       ORDER BY stored_at, seq LIMIT ?5`,
    ).bind(
      productId,
      storedAt,
      seq,
      now - keptDays * 24 * 60 * 60 * 1000,
      size + 1,
    ),
  ])
  if (urls?.results.length === 0) {
    throw new Refusal(
      409,
      'message_events_off',
      'This product has no URL for message events, so none are kept. Set one in Settings.',
    )
  }
  const rows = (page?.results ?? []) as (EventRow & {
    seq: number
    stored_at: number
  })[]
  const events = rows.slice(0, size)
  const last = events.at(-1)
  return {
    events: events.map((row) => payloadOf(productId, row)),
    /** Always there: with nothing new it asks for the same place again. */
    next_after: last ? `${last.stored_at}.${last.seq}` : `${storedAt}.${seq}`,
    more: rows.length > size,
  }
}
