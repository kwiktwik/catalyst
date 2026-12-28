import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { decryptString, encryptString } from '../crypto'
import { getDb } from '../db/client'
import {
  messageEventLog,
  messageEvents,
  messageEventUrls,
  products,
} from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { connectProblem, type Poster } from '../signed-post'
import { type Actor, recordChange } from './changes'
import { invalid, Refusal } from './refusal'

/** Where a product gets its message events (docs/MESSAGE_EVENTS.md). The posting is `pipeline/message-events.ts`. */

export const poster: Poster = {
  name: 'The URL',
  userAgent: 'Catalyst-Events/1',
}

const text = (what: string) =>
  z
    .string({ error: `Enter ${what}.` })
    .trim()
    .max(limits.channelFieldChars, { error: `This ${what} is too long.` })

export const messageEventsBody = z.object({
  url: text('a URL').min(1, { error: 'Enter a URL.' }),
  /** Left out or empty keeps the stored one. */
  secret: text('a signing secret').optional(),
})

/** Bound to the product, so a secret copied to another row does not open. */
const aadOf = (productId: string) => `message_events:${productId}`

/** `null` when the stored value does not open, as after a new `ENCRYPTION_KEY`. */
export async function openSecret(
  env: Bindings,
  productId: string,
  sealed: string,
): Promise<string | null> {
  try {
    return await decryptString(env.ENCRYPTION_KEY, sealed, aadOf(productId))
  } catch {
    return null
  }
}

/** The URL and how it goes, or `null` when none is set. Never the secret. */
export async function readMessageEvents(env: Bindings, productId: string) {
  const [row] = await getDb(env)
    .select({
      url: messageEventUrls.url,
      lastOkAt: messageEventUrls.lastOkAt,
      lastError: messageEventUrls.lastError,
      waiting: sql<number>`(SELECT count(*) FROM ${messageEvents} WHERE ${messageEvents.productId} = ${productId})`,
    })
    .from(messageEventUrls)
    .where(eq(messageEventUrls.productId, productId))
  if (!row) return null
  return {
    url: row.url,
    last_ok_at: isoTime(row.lastOkAt),
    last_error: row.lastError,
    waiting: row.waiting,
  }
}

/** The row in the log, for the write before it. */
const changed = (env: Bindings, productId: string, actor: Actor, now: number) =>
  recordChange(env, {
    productId,
    actor,
    action: 'edited',
    target: 'product',
    targetId: productId,
    details: { fields: ['message_events'] },
    now,
  })

/** Saves the URL once it answered a signed ping with a 2xx. */
export async function setMessageEvents(
  env: Bindings,
  productId: string,
  actor: Actor,
  input: z.infer<typeof messageEventsBody>,
) {
  const db = getDb(env)
  let secret = input.secret ?? ''
  if (secret === '') {
    const [stored] = await db
      .select({ secret: messageEventUrls.secret })
      .from(messageEventUrls)
      .where(eq(messageEventUrls.productId, productId))
    const opened = stored && (await openSecret(env, productId, stored.secret))
    if (!opened) throw invalid('secret', 'Enter a signing secret.')
    secret = opened
  }
  const problem = await connectProblem({ url: input.url, secret }, poster)
  if (problem) throw new Refusal(422, 'verify_failed', problem)

  const now = Date.now()
  const values = {
    url: input.url,
    secret: await encryptString(env.ENCRYPTION_KEY, secret, aadOf(productId)),
    updatedAt: now,
    lastError: null,
  }
  await db.batch([
    db
      .insert(messageEventUrls)
      .select(
        // Not for a product deleted during the ping.
        sql`SELECT ${productId}, ${values.url}, ${values.secret}, ${now}, ${now}, NULL, NULL
          FROM ${products} WHERE ${products.id} = ${productId} AND ${products.deletedAt} IS NULL`,
      )
      .onConflictDoUpdate({ target: messageEventUrls.productId, set: values }),
    changed(env, productId, actor, now),
    // What waited for the old URL need not wait for its next try.
    db
      .update(messageEvents)
      .set({ dueAt: now })
      .where(eq(messageEvents.productId, productId)),
  ])
  return readMessageEvents(env, productId)
}

/** Nothing is stored or posted from here on, and what still waited or could be listed is gone. */
export async function removeMessageEvents(
  env: Bindings,
  productId: string,
  actor: Actor,
): Promise<void> {
  const db = getDb(env)
  await db.batch([
    db
      .delete(messageEventUrls)
      .where(eq(messageEventUrls.productId, productId)),
    changed(env, productId, actor, Date.now()),
    db.delete(messageEvents).where(eq(messageEvents.productId, productId)),
    db.delete(messageEventLog).where(eq(messageEventLog.productId, productId)),
  ])
}
