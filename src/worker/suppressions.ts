import { and, asc, eq, inArray, lte, type SQL, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { addressesOf, addressSpelling, usersWithAddress } from './addresses'
import { type ChannelAdapter, listMediums } from './channels'
import { getDb } from './db/client'
import {
  addressSuppressions,
  messageEvents,
  messageEventUrls,
  providerResumes,
  type SuppressionSource,
  suppressions,
} from './db/schema'
import type { Bindings } from './env'

/**
 * Who unsubscribed from what (docs/UNSUBSCRIBE.md): a row in `suppressions`
 * stops a user, a row in `address_suppressions` stops an address, whoever has
 * it. `dispatch` reads both before every send. Every write goes through here,
 * and says who made it, so the product's server hears of it.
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
  // `+user_id`: the UNION wants them sorted, and an index on `user_id` would do
  // that by reading every message of the product instead of those to the address.
  return env.DB.prepare(
    `SELECT user_id AS userId FROM suppressions
     WHERE product_id = ?1 AND medium = ?2 AND user_id IN (
       SELECT value FROM json_each(?3)
       UNION
       SELECT +user_id FROM deliveries WHERE product_id = ?1 AND provider_address = ?4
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
 * How a subscription changed. `agent` is stored as `api`, the source such an
 * unsubscribe always had. A change by the customer's own API call (`api`) is
 * the one they know of, so it makes no message event.
 */
export type ChangedBy = SuppressionSource | 'agent'

type Statement = BatchItem<'sqlite'>
type Statements = [Statement, ...Statement[]]

/** For `db.batch`, which wants to see that there is one. */
const batchOf = (...statements: Statement[]) => statements as Statements

/** Later than every row. */
const always = Number.MAX_SAFE_INTEGER

const idList = (ids: string[]) => sql`json_each(${JSON.stringify(ids)})`

/**
 * The message event of a change (docs/MESSAGE_EVENTS.md), for the batch that
 * makes the change and before it: `changed` is asked while the old rows are
 * still there. It holds for a user `u.value` whose subscription this changes.
 * Nothing when the product has no URL.
 */
async function subscriptionEvent(
  env: Bindings,
  { productId, medium }: Omit<Recipient, 'userId'>,
  type: 'unsubscribed' | 'resubscribed',
  by: ChangedBy,
  who: { userIds: string[]; address?: string | null },
  now: number,
  changed: SQL,
  /** Whether it is an event with no user too. */
  addressChanged: SQL = sql`0`,
): Promise<Statement[]> {
  if (by === 'api') return []
  const db = getDb(env)
  const [url] = await db
    .select({ productId: messageEventUrls.productId })
    .from(messageEventUrls)
    .where(eq(messageEventUrls.productId, productId))
  if (!url) return []
  let address = who.address ?? null
  if (address === null) {
    const own = await addressesOf(env, productId, medium, who.userIds)
    if (own.length === 1) address = own[0] ?? null
  }
  // `db.batch` takes no `db.run` with values; this names every column, in the order of the table.
  return [
    db.insert(messageEvents).select(sql`
      SELECT ${`mev_${crypto.randomUUID().replaceAll('-', '')}`}, ${productId}, ${type}, ${now}, '', '', NULL, NULL, '',
        CASE json_array_length(x.ids) WHEN 1 THEN x.ids->>0 ELSE '' END, NULL, NULL,
        json_object('medium', ${medium}, 'reach', 'everything', 'source', ${by},
          'user_ids', json(x.ids), 'address', ${address}), 0, ${now}
      FROM (SELECT json_group_array(u.value) AS ids FROM ${idList(who.userIds)} u WHERE ${changed}) x
      WHERE EXISTS (SELECT 1 FROM message_event_urls m WHERE m.product_id = ${productId})
        AND (json_array_length(x.ids) > 0 OR ${addressChanged})`),
  ]
}

/** A `suppressions` row of the user `u.value`. */
const ownRow = (
  { productId, medium }: Omit<Recipient, 'userId'>,
  more: SQL = sql``,
) => sql`EXISTS (SELECT 1 FROM suppressions s
  WHERE s.product_id = ${productId} AND s.medium = ${medium} AND s.user_id = u.value ${more})`

/** The event of a subscribe that removes the rows up to `at`. Who has a newer one is still unsubscribed. */
function resubscribedEvent(
  env: Bindings,
  of: Omit<Recipient, 'userId'>,
  by: ChangedBy,
  who: { userIds: string[]; address?: string | null },
  /** Every address whose rows go. */
  addresses: string[],
  now: number,
  at = always,
): Promise<Statement[]> {
  const rows = (when: SQL) => sql`EXISTS (SELECT 1 FROM address_suppressions
    WHERE ${addressRows(of.productId, of.medium, addresses)} AND created_at ${when})`
  const gone = rows(sql`<= ${at}`)
  const stays = rows(sql`> ${at}`)
  return subscriptionEvent(
    env,
    of,
    'resubscribed',
    by,
    who,
    now,
    sql`NOT ${ownRow(of, sql`AND s.created_at > ${at}`)} AND NOT ${stays} AND (${ownRow(of)} OR ${gone})`,
    // Nobody has the address yet.
    who.userIds.length === 0 ? gone : undefined,
  )
}

/**
 * The statements, for a batch; the last one is the row. Repeating it keeps the
 * first row, so the person's page shows when the person first unsubscribed and how.
 */
export async function suppress(
  env: Bindings,
  recipient: Recipient,
  by: ChangedBy,
  now: number,
): Promise<Statements> {
  const row = getDb(env)
    .insert(suppressions)
    .values({
      ...recipient,
      source: by === 'agent' ? 'api' : by,
      createdAt: now,
    })
    .onConflictDoNothing()
  const event = await subscriptionEvent(
    env,
    recipient,
    'unsubscribed',
    by,
    { userIds: [recipient.userId] },
    now,
    sql`NOT ${ownRow(recipient)}`,
  )
  return batchOf(...event, row)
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
export async function unsuppress(
  env: Bindings,
  recipient: Recipient,
  by: ChangedBy,
  now: number,
): Promise<Statements> {
  const { productId, medium, userId } = recipient
  const addresses = await addressesOf(env, productId, medium, [userId])
  const event = await resubscribedEvent(
    env,
    recipient,
    by,
    { userIds: [userId] },
    addresses,
    now,
  )
  return batchOf(
    ...event,
    getDb(env).delete(suppressions).where(rowOf(recipient)),
    unsuppressAddresses(env, productId, medium, addresses),
  )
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
 * same set at the provider. A newer `STOP` moves the row's time forward, so a
 * `START` that arrives late, but was written before it, removes nothing. A
 * `START` also undoes an unsubscribe of the address, or it would change nothing
 * for the person.
 *
 * A provider's stop that is older than the last resume there does nothing. A
 * `STOP` that arrives late does stop: the person wrote it to this product.
 */
export async function applyReply(
  env: Bindings,
  of: Omit<Recipient, 'userId'>,
  who: { userIds: string[]; address: string | null },
  stop: boolean,
  source: 'reply' | 'provider',
  at: number,
  now: number,
): Promise<void> {
  const db = getDb(env)
  const { productId, medium } = of
  const users = idList(who.userIds)
  if (stop) {
    const stops =
      source === 'provider'
        ? sql`NOT EXISTS (
            SELECT 1 FROM provider_resumes r
            WHERE r.product_id = ${productId} AND r.medium = ${medium} AND r.user_id = u.value AND r.at > ${at}
          )`
        : sql`true`
    await db.batch(
      batchOf(
        ...(await subscriptionEvent(
          env,
          of,
          'unsubscribed',
          source,
          who,
          now,
          sql`${stops} AND NOT ${ownRow(of)}`,
        )),
        db
          .insert(suppressions)
          .select(
            sql`SELECT ${productId}, ${medium}, u.value, ${source}, ${at} FROM ${users} u WHERE ${stops}`,
          )
          .onConflictDoUpdate({
            target: [
              suppressions.productId,
              suppressions.medium,
              suppressions.userId,
            ],
            set: {
              source: sql`excluded.source`,
              createdAt: sql`excluded.created_at`,
            },
            setWhere: sql`excluded.created_at > ${suppressions.createdAt}`,
          }),
      ),
    )
    return
  }
  const addresses = await addressesOf(env, productId, medium, who.userIds)
  if (who.address !== null) addresses.push(who.address)
  await db.batch(
    batchOf(
      ...(await resubscribedEvent(env, of, source, who, addresses, now, at)),
      db
        .delete(suppressions)
        .where(
          and(
            eq(suppressions.productId, productId),
            eq(suppressions.medium, medium),
            lte(suppressions.createdAt, at),
            sql`${suppressions.userId} IN (SELECT u.value FROM ${users} u)`,
          ),
        ),
      db
        .delete(addressSuppressions)
        .where(
          and(
            addressRows(productId, medium, addresses),
            lte(addressSuppressions.createdAt, at),
          ),
        ),
      ...(source === 'provider'
        ? [
            db
              .insert(providerResumes)
              .select(
                sql`SELECT ${productId}, ${medium}, u.value, ${at} FROM ${users} u WHERE true`,
              )
              .onConflictDoUpdate({
                target: [
                  providerResumes.productId,
                  providerResumes.medium,
                  providerResumes.userId,
                ],
                set: { at: sql`max(${providerResumes.at}, excluded.at)` },
              }),
          ]
        : []),
    ),
  )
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
