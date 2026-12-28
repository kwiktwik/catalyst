import { z } from 'zod'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { openSecret, poster } from '../services/message-events'
import { noAnswerSentence, type SignedTarget, signedPost } from '../signed-post'

/**
 * Message events (docs/MESSAGE_EVENTS.md): what became of a message, and who
 * unsubscribed, subscribed again or has an address that bounced, posted to the customer's own server. A
 * trigger on `deliveries` and `suppressions.ts` or `bounces.ts` store each one with the change
 * itself. The cron finds the products that have some due, and the
 * `catalyst-sends` consumer posts them, a page at a time.
 */

export const messageEventsMessage = z.object({
  type: z.literal('message_events'),
  product_id: z.string().min(1),
})

type MessageEventsMessage = z.infer<typeof messageEventsMessage>

function send(env: Bindings, productIds: string[]): Promise<unknown> {
  return env.SENDS.sendBatch(
    productIds.map((id) => ({
      body: {
        type: 'message_events',
        product_id: id,
      } satisfies MessageEventsMessage,
      contentType: 'json' as const,
    })),
  )
}

/** The cron: one queue message for every product with an event that is due. */
export async function queueMessageEvents(
  env: Bindings,
  now: number,
): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT u.product_id FROM message_event_urls u
     JOIN products p ON p.id = u.product_id AND p.deleted_at IS NULL
     WHERE EXISTS (SELECT 1 FROM message_events e WHERE e.product_id = u.product_id AND e.due_at <= ?1)`,
  )
    .bind(now)
    .all<{ product_id: string }>()
  const page = 100
  for (let at = 0; at < results.length; at += page) {
    await send(
      env,
      results.slice(at, at + page).map((row) => row.product_id),
    )
  }
}

/** The columns `payloadOf` reads. */
export const payloadColumns = `id, type, at, delivery_id, rule_id, rule_name, flow_step_id, event_id,
  user_id, provider_message_id, reason, body, transactional`

export type EventRow = {
  id: string
  type: string
  at: number
  delivery_id: string
  rule_id: string
  rule_name: string | null
  flow_step_id: string | null
  event_id: string
  user_id: string
  provider_message_id: string | null
  reason: string | null
  body: string | null
  /** `null` on an event from before there was a kind: marketing. */
  transactional: number | null
}

/** One event as JSON, the same when it is posted and when it is listed. */
export function payloadOf(productId: string, row: EventRow) {
  if (row.body !== null) {
    return {
      id: row.id,
      type: `subscription.${row.type}`,
      at: new Date(row.at).toISOString(),
      product_id: productId,
      ...(JSON.parse(row.body) as object),
    }
  }
  const source = { id: row.rule_id, name: row.rule_name }
  // Without a message it is about a person a flow held out (`flow-events.ts`).
  const heldOut = row.delivery_id === ''
  const inFlow = heldOut || row.flow_step_id !== null
  return {
    id: row.id,
    type: `message.${row.type}`,
    at: new Date(row.at).toISOString(),
    product_id: productId,
    delivery_id: heldOut ? null : row.delivery_id,
    rule: inFlow ? null : source,
    flow: inFlow ? source : null,
    step_id: row.flow_step_id,
    event_id: row.event_id,
    user_id: row.user_id,
    transactional: row.transactional === 1,
    provider_message_id: row.provider_message_id,
    reason: row.reason,
  }
}

/** Posts one event. Returns why it failed, or `null` for a 2xx. */
async function post(
  target: SignedTarget,
  productId: string,
  row: EventRow,
): Promise<string | null> {
  const answer = await signedPost(
    target,
    row.id,
    payloadOf(productId, row),
    poster,
  )
  if (answer.kind !== 'status') return noAnswerSentence(answer, poster)
  return answer.status >= 200 && answer.status < 300
    ? null
    : `${poster.name} answered ${answer.status}.`
}

const delays = JSON.stringify(limits.messageEvents.retryDelaysMs)

/** The next try of the events `where` picks, or their end after the last one. Its values are `?3` on, `?2` is now. */
function plan(env: Bindings, now: number, where: string, ...values: string[]) {
  const next = `json_extract(?1, '$[' || attempts || ']')`
  return [
    env.DB.prepare(
      `DELETE FROM message_events WHERE ${next} IS NULL AND (${where})`,
    ).bind(delays, now, ...values),
    env.DB.prepare(
      `UPDATE message_events SET due_at = ?2 + ${next}, attempts = attempts + 1 WHERE ${where}`,
    ).bind(delays, now, ...values),
  ]
}

/**
 * Claims one page of a product's due events and posts them. The claim moves
 * `due_at`, so two consumers never have the same event, and one that stops
 * half way leaves the rest for later. An event can so be posted twice, with the
 * same id.
 *
 * When every post of a round fails, the URL is down: no more are tried, and all
 * that is due waits for the next step of the ladder. So a dead URL costs one
 * round a minute, however many events wait.
 */
export async function postMessageEvents(
  env: Bindings,
  productId: string,
  now: number,
): Promise<void> {
  const { page, atOnce, leaseMs } = limits.messageEvents
  const target = await env.DB.prepare(
    `SELECT u.url, u.secret FROM message_event_urls u
     JOIN products p ON p.id = u.product_id AND p.deleted_at IS NULL
     WHERE u.product_id = ?1`,
  )
    .bind(productId)
    .first<SignedTarget>()
  if (!target) return
  const { results: rows } = await env.DB.prepare(
    `UPDATE message_events SET due_at = ?2 + ${leaseMs}
     WHERE id IN (
       SELECT id FROM message_events WHERE product_id = ?1 AND due_at <= ?2
       ORDER BY due_at, rowid LIMIT ${page}
     )
     RETURNING ${payloadColumns}`,
  )
    .bind(productId, now)
    .all<EventRow>()
  if (rows.length === 0) return

  const posted: string[] = []
  let failed: string[] = []
  let lastError: string | null = null
  let down = false
  const secret = await openSecret(env, productId, target.secret)
  if (secret === null) {
    down = true
    lastError =
      'The signing secret can no longer be read. Enter it again in Settings.'
  }
  for (let at = 0; at < rows.length && !down; at += atOnce) {
    const round = rows.slice(at, at + atOnce)
    const problems = await Promise.all(
      round.map((row) =>
        post({ url: target.url, secret: secret ?? '' }, productId, row),
      ),
    )
    round.forEach((row, index) => {
      const problem = problems[index] ?? null
      if (problem === null) posted.push(row.id)
      else {
        failed.push(row.id)
        lastError = problem
      }
    })
    down = problems.every((problem) => problem !== null)
  }
  if (down) {
    const done = new Set(posted)
    failed = rows.map((row) => row.id).filter((id) => !done.has(id))
  }

  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM message_events WHERE id IN (SELECT value FROM json_each(?1))',
    ).bind(JSON.stringify(posted)),
    ...plan(
      env,
      now,
      'id IN (SELECT value FROM json_each(?3))',
      JSON.stringify(failed),
    ),
    // After the ones above, whose `due_at` is later now.
    ...(down
      ? plan(env, now, 'product_id = ?3 AND due_at <= ?2', productId)
      : []),
    // Not for a URL that was changed meanwhile.
    env.DB.prepare(
      `UPDATE message_event_urls SET last_ok_at = coalesce(?2, last_ok_at), last_error = ?3
       WHERE product_id = ?1 AND url = ?4 AND secret = ?5`,
    ).bind(
      productId,
      posted.length > 0 ? now : null,
      lastError,
      target.url,
      target.secret,
    ),
  ])
  if (!down && rows.length === page) await send(env, [productId])
}
