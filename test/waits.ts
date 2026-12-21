import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import { dispatch } from '../src/worker/pipeline/dispatch'
import { type TickResult, tick } from '../src/worker/pipeline/tick'
import { call } from './api'
import { channelsPath } from './channels'
import { eventRows, track } from './ingest'
import { type DeliveryRow, deliveryRows, type SendIngest } from './rules'

/**
 * Helpers for the waits, retries and repair tests (KWIK-1728). Time moves only
 * through the `now` given to `tick` and `dispatch`; no test sleeps. The sends
 * queue is the setup's recording queue: `tickAt` returns what one tick
 * published, and `dispatchAt` is the sends consumer with its clock set.
 */

export const minute = 60_000
export const hour = 60 * minute
export const day = 24 * hour

/** One cron tick at `now`. Returns its counts and the delivery ids it published, in publish order. */
export async function tickAt(
  setup: SendIngest,
  now: number,
): Promise<{ result: TickResult; ids: string[] }> {
  const result = await tick(setup.env, now)
  const ids = (setup.sends.take() as Array<{ type: string; id: string }>).map(
    (message) => {
      expect(message.type).toBe('delivery')
      return message.id
    },
  )
  return { result, ids }
}

/** The sends consumer at `now`: `dispatch` for each id, in order. */
export async function dispatchAt(
  setup: SendIngest,
  ids: string[],
  now: number,
): Promise<void> {
  for (const id of ids) await dispatch(setup.env, id, now)
}

/** One tick at `now`, then every id it published through `dispatch` at the same `now`. */
export async function tickAndDrain(
  setup: SendIngest,
  now: number,
): Promise<string[]> {
  const { ids } = await tickAt(setup, now)
  await dispatchAt(setup, ids, now)
  return ids
}

/** `/v1/track` must answer `202`. */
export async function trackOk(
  setup: SendIngest,
  body: Record<string, unknown>,
) {
  const response = await track(setup, body)
  expect(response.status).toBe(202)
  return ((await response.json()) as { event_id: string }).event_id
}

/** The one delivery of the product. */
export async function onlyDelivery(productId: string): Promise<DeliveryRow> {
  const rows = await deliveryRows(productId)
  expect(rows).toHaveLength(1)
  return rows[0] as DeliveryRow
}

/** `received_at` of one stored event. */
export async function receivedAt(
  productId: string,
  eventId: string,
): Promise<number> {
  const row = (await eventRows(productId)).find((e) => e.event_id === eventId)
  if (!row) throw new Error(`no event ${eventId}`)
  return row.received_at
}

/**
 * Storage is shared by the tests of one file and `tick` reads every product,
 * so a file that ticks starts each test from no deliveries.
 */
export async function clearDeliveries(): Promise<void> {
  await env.DB.prepare('DELETE FROM deliveries').run()
}

/** Sets columns of one delivery straight in D1, the way a crash would leave it. */
export async function setDelivery(
  id: string,
  values: Record<string, string | number | null>,
): Promise<void> {
  const keys = Object.keys(values)
  await env.DB.prepare(
    `UPDATE deliveries SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(', ')} WHERE id = ?1`,
  )
    .bind(id, ...keys.map((k) => values[k] ?? null))
    .run()
}

/** Connects a test kind (`fake` or `fake_idem`) and returns its channel id. */
export async function connectKind(
  setup: SendIngest,
  kind: string,
  name: string,
): Promise<string> {
  const response = await call('POST', channelsPath(setup.productId), {
    session: setup.session,
    body: {
      kind,
      name,
      config: { account: 'Acme', token: 'tok_live_abcdef123456' },
    },
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { channel: { id: string } }).channel.id
}

/** An ISO time `ms` before the real clock (an `occurred_at` must not be in the future). */
export function agoIso(ms: number): string {
  return new Date(Date.now() - ms).toISOString()
}
