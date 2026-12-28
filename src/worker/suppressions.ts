import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { addressesOf, addressSpelling, usersWithAddress } from './addresses'
import { type ChannelAdapter, listMediums } from './channels'
import { getDb } from './db/client'
import {
  addressSuppressions,
  type SuppressionSource,
  suppressions,
} from './db/schema'
import type { Bindings } from './env'

/**
 * Who unsubscribed from what (docs/UNSUBSCRIBE.md): a row in `suppressions`
 * stops a user, a row in `address_suppressions` stops an address, whoever has
 * it. `dispatch` reads both before every send.
 */

export type Recipient = { productId: string; medium: string; userId: string }

function rowOf({ productId, medium, userId }: Recipient) {
  return and(
    eq(suppressions.productId, productId),
    eq(suppressions.medium, medium),
    eq(suppressions.userId, userId),
  )
}

function addressRows(productId: string, medium: string, addresses: string[]) {
  return and(
    eq(addressSuppressions.productId, productId),
    eq(addressSuppressions.medium, medium),
    sql`${addressSuppressions.address} IN (SELECT value FROM json_each(${JSON.stringify(addresses)}))`,
  )
}

/** Whether the user, or the address a message would go to, unsubscribed. */
export async function isSuppressed(
  env: Bindings,
  { productId, medium, userId }: Recipient,
  adapter: ChannelAdapter,
  to: string | null,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS hit FROM suppressions WHERE product_id = ?1 AND medium = ?2 AND user_id = ?3
     UNION ALL
     SELECT 1 FROM address_suppressions WHERE product_id = ?1 AND medium = ?2 AND address = ?4
     LIMIT 1`,
  )
    .bind(
      productId,
      medium,
      userId,
      to === null ? null : addressSpelling(adapter, to),
    )
    .first<{ hit: number }>()
  return row !== null
}

/**
 * For a send that starts from an address, not from a user: whether the address
 * unsubscribed, or a person of this product who has it (`userId`). People
 * Catalyst reached at the address under the provider's spelling count too.
 */
export async function unsubscribedAt(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  address: string,
): Promise<{ userId: string | null } | null> {
  const users = await usersWithAddress(env, productId, adapter, address)
  return env.DB.prepare(
    `SELECT user_id AS userId FROM suppressions
     WHERE product_id = ?1 AND medium = ?2 AND user_id IN (
       SELECT value FROM json_each(?3)
       UNION
       SELECT user_id FROM deliveries WHERE product_id = ?1 AND provider_address = ?4
     )
     UNION ALL
     SELECT NULL FROM address_suppressions
     WHERE product_id = ?1 AND medium = ?2 AND address = ?4
     ORDER BY userId DESC LIMIT 1`,
  )
    .bind(
      productId,
      adapter.medium,
      JSON.stringify(users),
      addressSpelling(adapter, address),
    )
    .first<{ userId: string | null }>()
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

/** Whether `unsuppress` has a row to remove, for the log: asked before it runs. */
export async function hasUnsubscribed(env: Bindings, recipient: Recipient) {
  const { productId, medium, userId } = recipient
  const addresses = await addressesOf(env, productId, medium, [userId])
  return sql`(EXISTS (SELECT 1 FROM ${suppressions} WHERE ${rowOf(recipient)})
    OR EXISTS (SELECT 1 FROM ${addressSuppressions} WHERE ${addressRows(productId, medium, addresses)}))`
}

/**
 * The statements that let a person get messages again. The unsubscribe of the
 * address they have now goes too: it would stop them all the same.
 */
export async function unsuppress(env: Bindings, recipient: Recipient) {
  const { productId, medium, userId } = recipient
  const addresses = await addressesOf(env, productId, medium, [userId])
  return [
    getDb(env).delete(suppressions).where(rowOf(recipient)),
    unsuppressAddresses(env, productId, medium, addresses),
  ] as const
}

/** Stops these addresses, in their one spelling. Repeating it keeps the first time. */
export async function suppressAddresses(
  env: Bindings,
  productId: string,
  medium: string,
  addresses: string[],
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO address_suppressions (product_id, medium, address, created_at)
     SELECT ?1, ?2, value, ?4 FROM json_each(?3) WHERE true
     ON CONFLICT DO NOTHING`,
  )
    .bind(productId, medium, JSON.stringify(addresses), now)
    .run()
}

export function unsuppressAddresses(
  env: Bindings,
  productId: string,
  medium: string,
  addresses: string[],
) {
  return getDb(env)
    .delete(addressSuppressions)
    .where(addressRows(productId, medium, addresses))
}

/**
 * A `STOP` or `START` from these users, written at `at` from `address`, or the
 * same set at the provider. A newer
 * `STOP` moves the row's time forward, so a `START` that arrives late, but was
 * written before it, removes nothing. A `START` also undoes an unsubscribe of
 * the address, or it would change nothing for the person.
 *
 * A provider's stop that is older than the last resume there does nothing. A
 * `STOP` that arrives late does stop: the person wrote it to this product.
 */
export async function applyReply(
  env: Bindings,
  { productId, medium }: Omit<Recipient, 'userId'>,
  { userIds, address }: { userIds: string[]; address: string | null },
  stop: boolean,
  source: 'reply' | 'provider',
  at: number,
): Promise<void> {
  const ids = JSON.stringify(userIds)
  if (stop) {
    await env.DB.prepare(
      `INSERT INTO suppressions (product_id, medium, user_id, source, created_at)
       SELECT ?1, ?2, value, ?5, ?4 FROM json_each(?3)
       WHERE ?5 <> 'provider' OR NOT EXISTS (
         SELECT 1 FROM provider_resumes r
         WHERE r.product_id = ?1 AND r.medium = ?2 AND r.user_id = value AND r.at > ?4
       )
       ON CONFLICT (product_id, medium, user_id) DO UPDATE SET
         source = excluded.source, created_at = excluded.created_at
       WHERE excluded.created_at > suppressions.created_at`,
    )
      .bind(productId, medium, ids, at, source)
      .run()
    return
  }
  const addresses = await addressesOf(env, productId, medium, userIds)
  if (address !== null) addresses.push(address)
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM suppressions
       WHERE product_id = ?1 AND medium = ?2 AND created_at <= ?4
         AND user_id IN (SELECT value FROM json_each(?3))`,
    ).bind(productId, medium, ids, at),
    env.DB.prepare(
      `DELETE FROM address_suppressions
       WHERE product_id = ?1 AND medium = ?2 AND created_at <= ?4
         AND address IN (SELECT value FROM json_each(?3))`,
    ).bind(productId, medium, JSON.stringify(addresses), at),
    ...(source === 'provider'
      ? [
          env.DB.prepare(
            `INSERT INTO provider_resumes (product_id, medium, user_id, at)
             SELECT ?1, ?2, value, ?4 FROM json_each(?3) WHERE true
             ON CONFLICT (product_id, medium, user_id) DO UPDATE SET at = max(at, excluded.at)`,
          ).bind(productId, medium, ids, at),
        ]
      : []),
  ])
}

export type Unsubscribed = {
  medium: string
  source: SuppressionSource
  createdAt: number
  /** Their address unsubscribed, not they themselves. */
  byAddress: boolean
}

/** What stops a user on the mediums of the registered kinds, one a medium. Their own unsubscribe comes before that of their address. */
export async function listSuppressions(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<Unsubscribed[]> {
  const own = await getDb(env)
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
  const others = listMediums({ perUser: true }).filter(
    (medium) => !own.some((row) => row.medium === medium),
  )
  const found = await Promise.all(
    others.map(async (medium) => {
      const addresses = await addressesOf(env, productId, medium, [userId])
      if (addresses.length === 0) return []
      const rows = await getDb(env)
        .select()
        .from(addressSuppressions)
        .where(addressRows(productId, medium, addresses))
      return rows.map(({ createdAt }) => ({
        medium,
        source: 'api' as const,
        createdAt,
        byAddress: true,
      }))
    }),
  )
  return [
    ...own.map(({ medium, source, createdAt }) => ({
      medium,
      source,
      createdAt,
      byAddress: false,
    })),
    ...found.flat(),
  ].sort((a, b) => a.medium.localeCompare(b.medium))
}

/** When the user or the address they have now last unsubscribed from the medium, or `null`. */
export async function lastUnsubscribed(
  env: Bindings,
  { productId, medium, userId }: Recipient,
): Promise<number | null> {
  const addresses = await addressesOf(env, productId, medium, [userId])
  const row = await env.DB.prepare(
    `SELECT max(at) AS at FROM (
       SELECT created_at AS at FROM suppressions
         WHERE product_id = ?1 AND medium = ?2 AND user_id = ?3
       UNION ALL
       SELECT created_at FROM address_suppressions
         WHERE product_id = ?1 AND medium = ?2 AND address IN (SELECT value FROM json_each(?4)))`,
  )
    .bind(productId, medium, userId, JSON.stringify(addresses))
    .first<{ at: number | null }>()
  return row?.at ?? null
}
