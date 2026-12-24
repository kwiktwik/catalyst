import { and, asc, eq, inArray } from 'drizzle-orm'
import { addressSpelling, usersWithAddress } from './addresses'
import { type ChannelAdapter, listMediums } from './channels'
import { getDb } from './db/client'
import { type SuppressionSource, suppressions } from './db/schema'
import type { Bindings } from './env'

/**
 * Who unsubscribed from what: one row per product, medium and user
 * (docs/UNSUBSCRIBE.md). `dispatch` reads it before every send.
 */

export type Recipient = { productId: string; medium: string; userId: string }

function rowOf({ productId, medium, userId }: Recipient) {
  return and(
    eq(suppressions.productId, productId),
    eq(suppressions.medium, medium),
    eq(suppressions.userId, userId),
  )
}

export async function isSuppressed(
  env: Bindings,
  recipient: Recipient,
): Promise<boolean> {
  const [row] = await getDb(env)
    .select({ source: suppressions.source })
    .from(suppressions)
    .where(rowOf(recipient))
    .limit(1)
  return row !== undefined
}

/**
 * A person of this product who has this address and unsubscribed from the
 * adapter's medium, or `null`. For a send that starts from an address, not
 * from a user. People Catalyst reached at the address under the provider's
 * spelling count too.
 */
export async function unsubscribedAt(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  address: string,
): Promise<string | null> {
  const users = await usersWithAddress(env, productId, adapter, address)
  const row = await env.DB.prepare(
    `SELECT user_id FROM suppressions
     WHERE product_id = ?1 AND medium = ?2 AND user_id IN (
       SELECT value FROM json_each(?3)
       UNION
       SELECT user_id FROM deliveries WHERE product_id = ?1 AND provider_address = ?4
     )
     ORDER BY user_id LIMIT 1`,
  )
    .bind(
      productId,
      adapter.medium,
      JSON.stringify(users),
      addressSpelling(adapter, address),
    )
    .first<{ user_id: string }>()
  return row?.user_id ?? null
}

/**
 * The statement: `await` it, or put it in a batch. Repeating it keeps the
 * first row, so the person's page shows when the person first unsubscribed and how.
 */
export function suppress(
  env: Bindings,
  recipient: Recipient,
  source: SuppressionSource,
  now: number,
) {
  return getDb(env)
    .insert(suppressions)
    .values({ ...recipient, source, createdAt: now })
    .onConflictDoNothing()
}

export function unsuppress(env: Bindings, recipient: Recipient) {
  return getDb(env).delete(suppressions).where(rowOf(recipient))
}

/**
 * A `STOP` or `START` from these users, written at `at`. A newer `STOP` moves
 * the row's time forward, so a `START` that arrives late, but was written
 * before it, removes nothing.
 */
export async function applyReply(
  env: Bindings,
  { productId, medium }: Omit<Recipient, 'userId'>,
  userIds: string[],
  stop: boolean,
  at: number,
): Promise<void> {
  const ids = JSON.stringify(userIds)
  const statement = stop
    ? env.DB.prepare(
        `INSERT INTO suppressions (product_id, medium, user_id, source, created_at)
         SELECT ?1, ?2, value, 'reply', ?4 FROM json_each(?3) WHERE true
         ON CONFLICT (product_id, medium, user_id) DO UPDATE SET
           source = excluded.source, created_at = excluded.created_at
         WHERE excluded.created_at > suppressions.created_at`,
      )
    : env.DB.prepare(
        `DELETE FROM suppressions
         WHERE product_id = ?1 AND medium = ?2 AND created_at <= ?4
           AND user_id IN (SELECT value FROM json_each(?3))`,
      )
  await statement.bind(productId, medium, ids, at).run()
}

/** A user's rows on the mediums of the registered kinds. */
export async function listSuppressions(
  env: Bindings,
  productId: string,
  userId: string,
) {
  return getDb(env)
    .select()
    .from(suppressions)
    .where(
      and(
        eq(suppressions.productId, productId),
        inArray(suppressions.medium, listMediums()),
        eq(suppressions.userId, userId),
      ),
    )
    .orderBy(asc(suppressions.medium))
}
