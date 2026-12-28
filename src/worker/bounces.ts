import { and, eq, isNull, type SQL, sql } from 'drizzle-orm'
import { addressesOf, addressSpelling, usersWithAddress } from './addresses'
import { type ChannelAdapter, listMediums } from './channels'
import { getDb } from './db/client'
import { addressSuppressions, bouncedAddresses, deliveries } from './db/schema'
import type { Bindings } from './env'
import {
  addressRows,
  anyBounced,
  batchOf,
  ownRow,
  type Recipient,
  type Statements,
  subscriptionEvent,
} from './suppressions'

/**
 * Addresses that bounced for good (docs/UNSUBSCRIBE.md, "Bounced addresses").
 * Nothing goes to one, transactional messages included, until a person allows
 * it again on the page of someone who has it. Subscribing again does not: that
 * says what the person wants, not that the address works.
 */

function rowsOf(productId: string, medium: string, addresses: string[]) {
  return and(
    eq(bouncedAddresses.productId, productId),
    eq(bouncedAddresses.medium, medium),
    sql`${bouncedAddresses.address} IN (SELECT value FROM json_each(${JSON.stringify(addresses)}))`,
    isNull(bouncedAddresses.allowedAt),
  )
}

/** Whether nothing may go to this address because it bounced. Read before every send. */
export async function isBounced(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  to: string | null,
): Promise<boolean> {
  const address = to === null ? null : addressSpelling(adapter, to)
  if (address === null) return false
  const rows = await getDb(env)
    .select({ address: bouncedAddresses.address })
    .from(bouncedAddresses)
    .where(rowsOf(productId, adapter.medium, [address]))
  return rows.length > 0
}

/**
 * A message bounced for good: the message says so, and its address gets nothing
 * more. A report older than the moment a person allowed the address is about an
 * earlier message, and leaves the address allowed.
 */
export async function bounceAddress(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  /** In its one spelling. */
  address: string,
  {
    deliveryId,
    reason,
    at,
  }: { deliveryId: string; reason: string; at: number },
  now: number,
): Promise<void> {
  const db = getDb(env)
  const { medium } = adapter
  const userIds = await usersWithAddress(env, productId, adapter, address)
  const isNew = sql`NOT EXISTS (SELECT 1 FROM ${bouncedAddresses}
    WHERE ${bouncedAddresses.productId} = ${productId} AND ${bouncedAddresses.medium} = ${medium}
      AND ${bouncedAddresses.address} = ${address}
      AND (${bouncedAddresses.allowedAt} IS NULL OR ${bouncedAddresses.allowedAt} >= ${at}))`
  const event = await subscriptionEvent(
    env,
    { productId, medium },
    'unsubscribed',
    'bounce',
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
        .insert(bouncedAddresses)
        .values({ productId, medium, address, reason, bouncedAt: at })
        .onConflictDoUpdate({
          target: [
            bouncedAddresses.productId,
            bouncedAddresses.medium,
            bouncedAddresses.address,
          ],
          set: { reason, bouncedAt: at, allowedAt: null },
          setWhere: sql`${bouncedAddresses.allowedAt} < ${at}`,
        }),
      db
        .update(deliveries)
        .set({
          status: 'failed',
          reason: 'bounced',
          lastError: reason || null,
          bouncedAt: at,
          deliveredAt: null,
          updatedAt: now,
        })
        .where(
          and(eq(deliveries.id, deliveryId), eq(deliveries.status, 'sent')),
        ),
    ),
  )
}

export type Bounced = {
  medium: string
  address: string
  reason: string
  bouncedAt: number
}

/** The addresses the user has now that bounced for good. */
export async function listBounced(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<Bounced[]> {
  const found = await Promise.all(
    listMediums({ perUser: true }).map(async (medium) => {
      const addresses = await addressesOf(env, productId, medium, [userId])
      if (addresses.length === 0) return []
      return getDb(env)
        .select({
          medium: bouncedAddresses.medium,
          address: bouncedAddresses.address,
          reason: bouncedAddresses.reason,
          bouncedAt: bouncedAddresses.bouncedAt,
        })
        .from(bouncedAddresses)
        .where(rowsOf(productId, medium, addresses))
    }),
  )
  return found.flat()
}

/**
 * The statements that allow the address a person has now, for everybody who has
 * it. The row stays, with the time, so an old report does not stop it again. An
 * unsubscribe stays too: who has one is not told as subscribed again.
 */
export async function allowAddress(
  env: Bindings,
  { productId, medium, userId }: Recipient,
  adapter: ChannelAdapter,
  now: number,
): Promise<{
  statements: Statements
  /** Whether this changes anything, for the log: asked before they run. */
  changed: SQL
}> {
  const addresses = await addressesOf(env, productId, medium, [userId])
  const [address] = addresses
  const changed = anyBounced(productId, medium, addresses)
  const event =
    address === undefined
      ? []
      : await subscriptionEvent(
          env,
          { productId, medium },
          'resubscribed',
          'dashboard',
          {
            userIds: await usersWithAddress(env, productId, adapter, address),
            address,
          },
          'everything',
          now,
          sql`${changed} AND NOT ${ownRow({ productId, medium })}
            AND NOT EXISTS (SELECT 1 FROM ${addressSuppressions} WHERE ${addressRows(productId, medium, addresses)})`,
        )
  return {
    statements: batchOf(
      ...event,
      getDb(env)
        .update(bouncedAddresses)
        .set({ allowedAt: now })
        .where(rowsOf(productId, medium, addresses)),
    ),
    changed,
  }
}
