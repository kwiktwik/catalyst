import { and, asc, eq, inArray, isNull, lte, type SQL, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { addressesOf, addressSpelling, usersWithAddress } from './addresses'
import { type ChannelAdapter, listMediums } from './channels'
import { getDb } from './db/client'
import {
  addressSuppressions,
  bouncedAddresses,
  deliveries,
  messageEvents,
  messageEventUrls,
  providerResumes,
  type Reach,
  type SuppressionSource,
  suppressions,
} from './db/schema'
import type { Bindings } from './env'
import { currentId, currentIdOf, currentUserId, currentUserIds } from './merges'
import { previewOn } from './preview'

/**
 * Who unsubscribed from what (docs/UNSUBSCRIBE.md): a row in `suppressions`
 * stops a user, a row in `address_suppressions` stops an address, whoever has
 * it. `dispatch` reads both before every send. Every write goes through here,
 * and says who made it, so the product's server hears of it.
 *
 * Each row has a reach: `marketing` leaves transactional messages, `everything`
 * leaves none. With `transactional` switched off (`preview.ts`) every row stops
 * every message, whatever its reach, and is told as `everything`.
 *
 * A user id that was merged into another person (`merges.ts`) stands for that
 * person everywhere here, also in a link of an old message.
 *
 * An address that bounced for good is something else (`bounces.ts`): nothing
 * here removes that.
 */

export type Recipient = { productId: string; medium: string; userId: string }

function rowOf({ productId, medium, userId }: Recipient) {
  return and(
    eq(suppressions.productId, productId),
    eq(suppressions.medium, medium),
    eq(suppressions.userId, userId),
  )
}

export function addressRows(
  productId: string,
  medium: string,
  addresses: string[],
) {
  return and(
    eq(addressSuppressions.productId, productId),
    eq(addressSuppressions.medium, medium),
    sql`${addressSuppressions.address} IN (SELECT value FROM json_each(${JSON.stringify(addresses)}))`,
  )
}

/**
 * Whether a row of `suppressions` stops everything. A reply does, also one an
 * older Worker wrote over a narrower row. A row from before there was a reach
 * has the one of its source: a person who set the switch off meant everything,
 * a link and the API meant marketing.
 */
const everythingIn = (table: 'suppressions' | 's' | 'excluded') =>
  `(${table}.source = 'reply' OR coalesce(${table}.reach = 'everything', ${table}.source = 'dashboard'))`

/**
 * Whether a row of `address_suppressions` stops everything for the user `?3`,
 * in a query with the product in `?1` and the medium in `?2`. Not when they
 * chose less on their page after it: the row is for everybody at the address,
 * so it stays as it is, and their own choice decides for them alone. A
 * complaint always does: only subscribing again takes it back.
 */
const addressStopsAll = `(reach IS 'everything' AND (source IS 'complaint' OR created_at >= coalesce((
  SELECT s.chosen_at FROM suppressions s
  WHERE s.product_id = ?1 AND s.medium = ?2 AND s.user_id = ${currentId('?1', '?3')}), 0)))`

const reachOf = (everything: number): Reach =>
  everything === 1 ? 'everything' : 'marketing'

/** The reach a person or the customer's server is told: what the row stops now. */
export const toldReach = (env: Bindings, reach: Reach): Reach =>
  previewOn(env, 'transactional') ? reach : 'everything'

/** Whether an unsubscribe with this reach stops the message. */
export function stopsMessage(
  env: Bindings,
  reach: Reach | null,
  transactional: boolean,
): boolean {
  if (reach === null) return false
  return !transactional || toldReach(env, reach) === 'everything'
}

/**
 * The wider reach of what the user, and the address a message would go to,
 * unsubscribed from, unless the user chose less on their page since. `null`:
 * neither did.
 */
export async function unsubscribedReach(
  env: Bindings,
  { productId, medium, userId }: Recipient,
  adapter: ChannelAdapter,
  to: string | null,
): Promise<Reach | null> {
  const row = await env.DB.prepare(
    `SELECT ${everythingIn('suppressions')} AS everything FROM suppressions
       WHERE product_id = ?1 AND medium = ?2 AND user_id = ${currentId('?1', '?3')}
     UNION ALL
     SELECT ${addressStopsAll} FROM address_suppressions
       WHERE product_id = ?1 AND medium = ?2 AND address = ?4
     ORDER BY everything DESC LIMIT 1`,
  )
    .bind(
      productId,
      medium,
      userId,
      to === null ? null : addressSpelling(adapter, to),
    )
    .first<{ everything: number }>()
  return row && reachOf(row.everything)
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
): Promise<{ userId: string | null; reach: Reach } | null> {
  const users = await usersWithAddress(env, productId, adapter, address)
  // `+user_id`: the UNION wants them sorted, and an index on `user_id` would do
  // that by reading every message of the product instead of those to the address.
  const row = await env.DB.prepare(
    `SELECT user_id AS userId, ${everythingIn('suppressions')} AS everything FROM suppressions
     WHERE product_id = ?1 AND medium = ?2 AND user_id IN (
       SELECT value FROM json_each(?3)
       UNION
       SELECT +user_id FROM deliveries WHERE product_id = ?1 AND provider_address = ?4
     )
     UNION ALL
     SELECT NULL, reach IS 'everything' FROM address_suppressions
     WHERE product_id = ?1 AND medium = ?2 AND address = ?4
     ORDER BY everything DESC, userId DESC LIMIT 1`,
  )
    .bind(
      productId,
      adapter.medium,
      JSON.stringify(users),
      addressSpelling(adapter, address),
    )
    .first<{ userId: string | null; everything: number }>()
  return row && { userId: row.userId, reach: reachOf(row.everything) }
}

/**
 * How a subscription changed. `agent` is stored as `api`, the source such an
 * unsubscribe always had. A change by the customer's own API call (`api`) is
 * the one they know of, so it makes no message event.
 */
export type ChangedBy = SuppressionSource | 'agent' | 'bounce'

type StoredBy = Exclude<ChangedBy, 'bounce'>

/** Asked again as the row is written: a merge in between must not leave it with the old id. */
const rowUser = ({ productId, userId }: Recipient) =>
  currentIdOf(productId, userId)

/** The same recipient by the id the person has now. */
async function current(env: Bindings, of: Recipient): Promise<Recipient> {
  return { ...of, userId: await currentUserId(env, of.productId, of.userId) }
}

const rowKey = [
  suppressions.productId,
  suppressions.medium,
  suppressions.userId,
]

export type Statement = BatchItem<'sqlite'>
export type Statements = [Statement, ...Statement[]]

/** For `db.batch`, which wants to see that there is one. */
export const batchOf = (...statements: Statement[]) => statements as Statements

/** Later than every row. */
const always = Number.MAX_SAFE_INTEGER

const idList = (ids: string[]) => sql`json_each(${JSON.stringify(ids)})`

/**
 * The message event of a change (docs/MESSAGE_EVENTS.md), for the batch that
 * makes the change and before it: `changed` is asked while the old rows are
 * still there. It holds for a user `u.value` whose subscription this changes.
 * Nothing when the product has no URL.
 */
export async function subscriptionEvent(
  env: Bindings,
  { productId, medium }: Omit<Recipient, 'userId'>,
  type: 'unsubscribed' | 'resubscribed',
  by: ChangedBy,
  who: { userIds: string[]; address?: string | null },
  reach: Reach,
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
        json_object('medium', ${medium}, 'reach', ${toldReach(env, reach)}, 'source', ${by},
          'user_ids', json(x.ids), 'address', ${address}), NULL, 0, ${now}
      FROM (SELECT json_group_array(u.value) AS ids FROM ${idList(who.userIds)} u WHERE ${changed}) x
      WHERE EXISTS (SELECT 1 FROM message_event_urls m WHERE m.product_id = ${productId})
        AND (json_array_length(x.ids) > 0 OR ${addressChanged})`),
  ]
}

/** A `suppressions` row of the user `u.value`. */
export const ownRow = (
  { productId, medium }: Omit<Recipient, 'userId'>,
  more: SQL = sql``,
) => sql`EXISTS (SELECT 1 FROM suppressions s
  WHERE s.product_id = ${productId} AND s.medium = ${medium} AND s.user_id = u.value ${more})`

/**
 * Whether an unsubscribe with this reach is news for the user `u.value`: they
 * have none, or one that stops less.
 */
function isNews(env: Bindings, of: Omit<Recipient, 'userId'>, reach: Reach) {
  const wider = reach === 'everything' && previewOn(env, 'transactional')
  return sql`NOT ${ownRow(of, wider ? sql.raw(`AND ${everythingIn('s')}`) : undefined)}`
}

/** Whether one of these addresses bounced for good and nobody allowed it since. */
export const anyBounced = (
  productId: string,
  medium: string,
  addresses: string[],
) => sql`EXISTS (SELECT 1 FROM ${bouncedAddresses}
  WHERE ${bouncedAddresses.productId} = ${productId} AND ${bouncedAddresses.medium} = ${medium}
    AND ${bouncedAddresses.address} IN (SELECT value FROM ${idList(addresses)})
    AND ${bouncedAddresses.allowedAt} IS NULL)`

/**
 * The event of a subscribe that removes the rows up to `at`. Who has a newer
 * one is still unsubscribed, and an address that bounced still gets nothing.
 */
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
  const stays = sql`(${rows(sql`> ${at}`)} OR ${anyBounced(of.productId, of.medium, addresses)})`
  return subscriptionEvent(
    env,
    of,
    'resubscribed',
    by,
    who,
    'everything',
    now,
    sql`NOT ${ownRow(of, sql`AND s.created_at > ${at}`)} AND NOT ${stays} AND (${ownRow(of)} OR ${gone})`,
    // Nobody has the address yet.
    who.userIds.length === 0 ? sql`(${gone} AND NOT ${stays})` : undefined,
  )
}

/**
 * The statements, for a batch; the last one is the row. Repeating it keeps the
 * first row, so the person's page shows when the person first unsubscribed and
 * how. Only one that stops more replaces it: a click on a link never lets
 * through what a `STOP` stopped.
 */
export async function suppress(
  env: Bindings,
  of: Recipient,
  by: StoredBy,
  reach: Reach,
  now: number,
): Promise<Statements> {
  const recipient = await current(env, of)
  const source = by === 'agent' ? 'api' : by
  const row = getDb(env)
    .insert(suppressions)
    .values({
      ...recipient,
      userId: rowUser(recipient),
      source,
      createdAt: now,
      reach,
    })
  const event = await subscriptionEvent(
    env,
    recipient,
    'unsubscribed',
    by,
    { userIds: [recipient.userId] },
    reach,
    now,
    isNews(env, recipient, reach),
  )
  return batchOf(
    ...event,
    reach === 'everything'
      ? row.onConflictDoUpdate({
          target: rowKey,
          set: { source, createdAt: now, reach },
          setWhere: sql.raw(`NOT ${everythingIn('suppressions')}`),
        })
      : row.onConflictDoNothing(),
  )
}

/**
 * The statements that set a person to exactly this reach, as one of the three
 * states on their page: also from everything back to marketing. An unsubscribe
 * of their address stays as it is, because others may have that address too:
 * `chosenAt` says that this person's own row decides over it (`addressStopsAll`).
 * Not over a complaint, so ask `hasComplaint` before `marketing`.
 */
export async function setReach(
  env: Bindings,
  of: Recipient,
  reach: Reach,
  now: number,
): Promise<{
  statements: Statements
  /** Whether this changes anything, for the log: asked before they run. */
  changed: SQL
}> {
  const recipient = await current(env, of)
  const asked = (news: SQL) =>
    sql`EXISTS (SELECT 1 FROM (SELECT ${recipient.userId} AS value) u WHERE ${news})`
  if (reach === 'everything') {
    return {
      statements: await suppress(env, recipient, 'dashboard', reach, now),
      changed: asked(isNews(env, recipient, reach)),
    }
  }
  const { productId, medium, userId } = recipient
  const addresses = await addressesOf(env, productId, medium, [userId])
  // They have no row that says marketing, or their address stops more than it says.
  const news = sql`NOT ${ownRow(
    recipient,
    sql`AND NOT ${sql.raw(everythingIn('s'))} AND NOT EXISTS (
      SELECT 1 FROM address_suppressions
      WHERE ${addressRows(productId, medium, addresses)} AND reach = 'everything'
        AND created_at >= coalesce(s.chosen_at, 0))`,
  )}`
  const event = await subscriptionEvent(
    env,
    recipient,
    'unsubscribed',
    'dashboard',
    { userIds: [userId] },
    reach,
    now,
    news,
  )
  const values = {
    source: 'dashboard',
    createdAt: now,
    reach,
    chosenAt: now,
  } as const
  const statements = batchOf(
    ...event,
    getDb(env)
      .insert(suppressions)
      .values({ ...recipient, userId: rowUser(recipient), ...values })
      .onConflictDoUpdate({
        target: rowKey,
        set: values,
        setWhere: asked(news),
      }),
  )
  return { statements, changed: asked(news) }
}

/** Whether somebody at the address the person has now marked a message as spam. */
export async function hasComplaint(
  env: Bindings,
  { productId, medium, userId }: Recipient,
): Promise<boolean> {
  const addresses = await addressesOf(env, productId, medium, [userId])
  const [row] = await getDb(env)
    .select({ address: addressSuppressions.address })
    .from(addressSuppressions)
    .where(
      and(
        addressRows(productId, medium, addresses),
        eq(addressSuppressions.source, 'complaint'),
      ),
    )
    .limit(1)
  return row !== undefined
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
  of: Recipient,
  by: StoredBy,
  now: number,
): Promise<Statements> {
  const recipient = await current(env, of)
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
    getDb(env)
      .delete(addressSuppressions)
      .where(addressRows(productId, medium, addresses)),
  )
}

/**
 * Stops these addresses, in their one spelling. Repeating it keeps the first
 * time, except for `everything`: that one also stops a person who chose less
 * on their page since (`addressStopsAll`), so it needs the new time.
 */
export async function suppressAddresses(
  env: Bindings,
  productId: string,
  medium: string,
  addresses: string[],
  reach: Reach,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO address_suppressions (product_id, medium, address, created_at, reach)
     SELECT ?1, ?2, value, ?4, ?5 FROM json_each(?3) WHERE true
     ON CONFLICT DO UPDATE SET reach = excluded.reach, created_at = excluded.created_at
       WHERE excluded.reach = 'everything'`,
  )
    .bind(productId, medium, JSON.stringify(addresses), now, reach)
    .run()
}

/** Undoes `suppressAddresses`. A complaint stays: that was the person at the address, not the product's server. */
export function unsuppressAddresses(
  env: Bindings,
  productId: string,
  medium: string,
  addresses: string[],
) {
  return getDb(env)
    .delete(addressSuppressions)
    .where(
      and(
        addressRows(productId, medium, addresses),
        isNull(addressSuppressions.source),
      ),
    )
}

/**
 * The person at this address marked a message as spam at `at`: nothing more
 * goes to it. Like an unsubscribe of the address, but told with its own source,
 * and only the person themselves takes it back. The mark on the message is in
 * the same batch, so the same report again changes nothing.
 */
export async function complain(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  /** In its one spelling. */
  address: string,
  deliveryId: string,
  at: number,
  now: number,
): Promise<void> {
  const db = getDb(env)
  const { medium } = adapter
  const userIds = await usersWithAddress(env, productId, adapter, address)
  const isNew = sql`NOT EXISTS (SELECT 1 FROM address_suppressions
    WHERE ${addressRows(productId, medium, [address])} AND source = 'complaint')`
  const event = await subscriptionEvent(
    env,
    { productId, medium },
    'unsubscribed',
    'complaint',
    { userIds, address },
    'everything',
    now,
    isNew,
    userIds.length === 0 ? isNew : undefined,
  )
  await db.batch(
    batchOf(
      ...event,
      db
        .insert(addressSuppressions)
        .values({
          productId,
          medium,
          address,
          createdAt: at,
          reach: 'everything',
          source: 'complaint',
        })
        .onConflictDoUpdate({
          target: [
            addressSuppressions.productId,
            addressSuppressions.medium,
            addressSuppressions.address,
          ],
          set: {
            createdAt: sql`max(excluded.created_at, ${addressSuppressions.createdAt})`,
            reach: 'everything',
            source: 'complaint',
          },
        }),
      db
        .update(deliveries)
        .set({ complainedAt: at })
        .where(eq(deliveries.id, deliveryId)),
    ),
  )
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
 *
 * A typed `STOP` stops everything. The provider's own switch is about marketing,
 * and never makes a wider unsubscribe narrower.
 */
export async function applyReply(
  env: Bindings,
  of: Omit<Recipient, 'userId'>,
  from: { userIds: string[]; address: string | null },
  stop: boolean,
  source: 'reply' | 'provider',
  at: number,
  now: number,
): Promise<void> {
  const db = getDb(env)
  const { productId, medium } = of
  const who = {
    ...from,
    userIds: await currentUserIds(env, productId, from.userIds),
  }
  const users = idList(who.userIds)
  const user = sql.raw(currentId('w.product_id', 'w.user_id'))
  const reach: Reach = source === 'reply' ? 'everything' : 'marketing'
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
          reach,
          now,
          sql`${stops} AND ${isNews(env, of, reach)}`,
        )),
        db
          .insert(suppressions)
          .select(
            sql`SELECT w.product_id, ${medium}, ${user}, ${source}, ${at}, ${reach}, NULL
              FROM (SELECT ${productId} AS product_id, u.value AS user_id FROM ${users} u WHERE ${stops}) w WHERE true`,
          )
          .onConflictDoUpdate({
            target: rowKey,
            set: {
              source: sql`excluded.source`,
              createdAt: sql`max(excluded.created_at, ${suppressions.createdAt})`,
              reach: sql.raw(
                `CASE WHEN ${everythingIn('suppressions')} THEN 'everything' ELSE excluded.reach END`,
              ),
            },
            setWhere: sql`excluded.created_at > ${suppressions.createdAt}
              OR ${sql.raw(`(${everythingIn('excluded')} AND NOT ${everythingIn('suppressions')})`)}`,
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
                sql`SELECT w.product_id, ${medium}, ${user}, ${at}
                  FROM (SELECT ${productId} AS product_id, u.value AS user_id FROM ${users} u) w WHERE true`,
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

/**
 * The statements that give B (`into`) what A (`from`) unsubscribed from on one
 * medium, as the two become one person (`services/merge-people.ts`), and leave
 * nothing under A. Each asks whether the merge was stored. Where either had an
 * unsubscribe the merged person has one, with the wider reach. `addresses` are
 * in their one spelling.
 *
 * An unsubscribe of an address goes with the address. So it gets a row of the
 * person only where the merged one has another address than A had, and a "no
 * marketing" either of them chose on their page never makes one narrower that
 * stopped the other from everything.
 */
export function joinSuppressions(
  env: Bindings,
  of: {
    productId: string
    medium: string
    from: string
    into: string
    mergeId: string
  },
  addresses: {
    from: string | null
    into: string | null
    merged: string | null
  },
): D1PreparedStatement[] {
  const stored = 'EXISTS (SELECT 1 FROM user_merges g WHERE g.id = ?5)'
  /** `?1` is the product, `?2` the medium, `?3` A, `?4` B and `?5` the merge. */
  const write = (text: string, ...values: unknown[]) =>
    env.DB.prepare(text).bind(
      of.productId,
      of.medium,
      of.from,
      of.into,
      of.mergeId,
      ...values,
    )
  /** As `addressStopsAll`, for a row `a` and one of the two, by the rows as they still are. */
  const stopsAll = (user: string) =>
    `(a.reach IS 'everything' AND (a.source IS 'complaint' OR a.created_at >= coalesce((
      SELECT o.chosen_at FROM suppressions o
      WHERE o.product_id = ?1 AND o.medium = ?2 AND o.user_id = ${user}), 0)))`
  const addressMoved = addresses.from !== addresses.merged
  const sameAddress = addresses.from !== null && !addressMoved
  return [
    write(
      `INSERT INTO suppressions (product_id, medium, user_id, source, created_at, reach, chosen_at)
       SELECT ?1, ?2, ?4, c.source, c.created_at, CASE c.everything WHEN 1 THEN 'everything' ELSE 'marketing' END,
         CASE WHEN EXISTS (
           SELECT 1 FROM address_suppressions a WHERE a.product_id = ?1 AND a.medium = ?2 AND (
             (a.address = ?6 AND ${stopsAll('?3')}) OR (a.address = ?7 AND ${stopsAll('?4')}))
         ) THEN NULL ELSE (
           SELECT max(o.chosen_at) FROM suppressions o
           WHERE o.product_id = ?1 AND o.medium = ?2 AND o.user_id IN (?3, ?4)
         ) END
       FROM (
         SELECT ${everythingIn('s')} AS everything, s.user_id <> ?4 AS place, s.source, s.created_at
         FROM suppressions s WHERE s.product_id = ?1 AND s.medium = ?2 AND s.user_id IN (?3, ?4)
         UNION ALL
         SELECT ${stopsAll('?3')}, 2, coalesce(a.source, 'api'), a.created_at
         FROM address_suppressions a
         WHERE a.product_id = ?1 AND a.medium = ?2 AND a.address = ?6 AND ?8
       ) c
       WHERE ${stored}
       ORDER BY c.everything DESC, c.place LIMIT 1
       ON CONFLICT (product_id, medium, user_id) DO UPDATE SET source = excluded.source,
         created_at = excluded.created_at, reach = excluded.reach, chosen_at = excluded.chosen_at`,
      addresses.from,
      addresses.into,
      addressMoved ? 1 : 0,
    ),
    write(
      `DELETE FROM suppressions WHERE product_id = ?1 AND medium = ?2 AND user_id = ?3 AND user_id <> ?4 AND ${stored}`,
    ),
    // When A resumed at the provider says something about A's address only.
    write(
      `INSERT INTO provider_resumes (product_id, medium, user_id, at)
       SELECT product_id, medium, ?4, at FROM provider_resumes
       WHERE product_id = ?1 AND medium = ?2 AND user_id = ?3 AND ?6 AND ${stored}
       ON CONFLICT (product_id, medium, user_id) DO UPDATE SET at = max(at, excluded.at)`,
      sameAddress ? 1 : 0,
    ),
    write(
      `DELETE FROM provider_resumes WHERE product_id = ?1 AND medium = ?2 AND user_id = ?3 AND user_id <> ?4 AND ${stored}`,
    ),
  ]
}

export type Unsubscribed = {
  medium: string
  source: SuppressionSource
  createdAt: number
  reach: Reach
  /** Their address unsubscribed, not they themselves. */
  byAddress: boolean
}

/**
 * What stops a user on the mediums of the registered kinds, one a medium: the
 * one that stops more, and their own before that of their address. As before a
 * send, their address does not stop more than they chose on their page since,
 * unless somebody there complained.
 */
export async function listSuppressions(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<Unsubscribed[]> {
  const rows = await getDb(env)
    .select({
      medium: suppressions.medium,
      source: suppressions.source,
      createdAt: suppressions.createdAt,
      everything: sql<number>`${sql.raw(everythingIn('suppressions'))}`,
      chosenAt: suppressions.chosenAt,
    })
    .from(suppressions)
    .where(
      and(
        eq(suppressions.productId, productId),
        inArray(suppressions.medium, listMediums()),
        eq(suppressions.userId, userId),
      ),
    )
    .orderBy(asc(suppressions.medium))
  const own = rows.map(
    ({ everything, chosenAt: _, ...row }): Unsubscribed => ({
      ...row,
      reach: toldReach(env, reachOf(everything)),
      byAddress: false,
    }),
  )
  const others = listMediums({ perUser: true }).filter(
    (medium) =>
      !own.some((row) => row.medium === medium && row.reach === 'everything'),
  )
  const stopped = await Promise.all(
    others.map(async (medium): Promise<Unsubscribed[]> => {
      const addresses = await addressesOf(env, productId, medium, [userId])
      if (addresses.length === 0) return []
      const chosenAt = rows.find((one) => one.medium === medium)?.chosenAt ?? 0
      const found = await getDb(env)
        .select()
        .from(addressSuppressions)
        .where(addressRows(productId, medium, addresses))
      const wide = found.find(
        (one) =>
          one.reach === 'everything' &&
          (one.source === 'complaint' || one.createdAt >= chosenAt),
      )
      const row = wide ?? found[0]
      if (!row) return []
      const reach = toldReach(env, wide ? 'everything' : 'marketing')
      const { createdAt } = row
      const source = row.source ?? 'api'
      return [{ medium, source, createdAt, reach, byAddress: true }]
    }),
  )
  const byAddress = stopped
    .flat()
    .filter(
      (row) =>
        row.reach === 'everything' ||
        !own.some((one) => one.medium === row.medium),
    )
  return [
    ...own.filter((row) => !byAddress.some((one) => one.medium === row.medium)),
    ...byAddress,
  ].sort((a, b) => a.medium.localeCompare(b.medium))
}

/** When the user or the address they have now last unsubscribed from the medium, and what they do not get now. `null`: they get everything. */
export async function lastUnsubscribed(
  env: Bindings,
  of: Recipient,
): Promise<{ at: number; reach: Reach } | null> {
  const { productId, medium, userId } = await current(env, of)
  const addresses = await addressesOf(env, productId, medium, [userId])
  const row = await env.DB.prepare(
    `SELECT max(at) AS at, max(everything) AS everything FROM (
       SELECT created_at AS at, ${everythingIn('suppressions')} AS everything FROM suppressions
         WHERE product_id = ?1 AND medium = ?2 AND user_id = ?3
       UNION ALL
       SELECT created_at, ${addressStopsAll} FROM address_suppressions
         WHERE product_id = ?1 AND medium = ?2 AND address IN (SELECT value FROM json_each(?4)))`,
  )
    .bind(productId, medium, userId, JSON.stringify(addresses))
    .first<{ at: number | null; everything: number }>()
  return row?.at == null
    ? null
    : { at: row.at, reach: toldReach(env, reachOf(row.everything)) }
}
