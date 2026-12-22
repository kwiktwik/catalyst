import { and, asc, eq, inArray } from 'drizzle-orm'
import { listMediums } from './channels'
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

/** Repeating it keeps the first row, so the User page shows when the person first unsubscribed and how. */
export async function suppress(
  env: Bindings,
  recipient: Recipient,
  source: SuppressionSource,
  now: number,
): Promise<void> {
  await getDb(env)
    .insert(suppressions)
    .values({ ...recipient, source, createdAt: now })
    .onConflictDoNothing()
}

export async function unsuppress(
  env: Bindings,
  recipient: Recipient,
): Promise<void> {
  await getDb(env).delete(suppressions).where(rowOf(recipient))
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
