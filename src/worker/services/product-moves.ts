import { and, eq, gt, isNull, lte, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { accounts, productMoves, products } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime, type SessionAccount } from '../http'
import { limits } from '../limits'
import { type ChangeAction, recordChange } from './changes'
import { invalid, notFound, Refusal } from './refusal'

/**
 * Giving a product to another account (docs/ACCOUNTS.md, "Move a product").
 * Everything of a product hangs off its id, so `products.account_id` is all
 * that changes. Only a person's session gets here: no tool calls any of this.
 */

export const moveBody = z.object({
  /** Typed by the owner, to confirm. */
  name: z.string({ error: 'Type the name of the product.' }).trim(),
  email: z
    .string({ error: 'Enter the email of the other account.' })
    .trim()
    .toLowerCase()
    .pipe(z.email({ error: 'Enter the email of the other account.' }).max(254)),
})

/** It can still be answered. */
function waits(now: number) {
  return gt(productMoves.expiresAt, now)
}

/** The move of this product that waits, or `null`. For its owner. */
export async function readMove(env: Bindings, productId: string, now: number) {
  const [row] = await getDb(env)
    .select({
      to: accounts.email,
      createdAt: productMoves.createdAt,
      expiresAt: productMoves.expiresAt,
    })
    .from(productMoves)
    .innerJoin(accounts, eq(accounts.id, productMoves.toAccountId))
    .where(and(eq(productMoves.productId, productId), waits(now)))
  return row
    ? {
        to: row.to,
        created_at: isoTime(row.createdAt),
        expires_at: isoTime(row.expiresAt),
      }
    : null
}

/** What `recordChange` needs for one of the four steps. */
function step(
  env: Bindings,
  action: ChangeAction,
  actor: SessionAccount,
  product: { id: string; name: string },
  emails: { from: string; to: string },
  now: number,
) {
  return recordChange(env, {
    productId: product.id,
    actor: { type: 'person', id: actor.id },
    action,
    target: 'product',
    targetId: product.id,
    details: { name: product.name, ...emails },
    now,
  })
}

async function findProduct(env: Bindings, productId: string) {
  const [row] = await getDb(env)
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(eq(products.id, productId))
  if (!row) throw notFound('There is no product with this id.')
  return row
}

export async function startMove(
  env: Bindings,
  productId: string,
  owner: SessionAccount,
  { name, email }: z.output<typeof moveBody>,
  now: number,
) {
  const db = getDb(env)
  const product = await findProduct(env, productId)
  if (name !== product.name) {
    throw invalid('name', 'This is not the name of the product.')
  }
  const [to] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.email, email))
  if (!to) {
    throw invalid(
      'email',
      'No account here has this email. That person has to log in to Catalyst once first.',
    )
  }
  if (to.id === owner.id) {
    throw invalid('email', 'The product is in this account already.')
  }
  const [, inserted] = await db.batch([
    db
      .delete(productMoves)
      .where(
        and(
          eq(productMoves.productId, productId),
          lte(productMoves.expiresAt, now),
        ),
      ),
    // One statement, so of two at once only one waits. Every column, in the
    // order of the schema.
    db.insert(productMoves).select(sql`
      SELECT ${`mov_${crypto.randomUUID()}`}, ${productId}, ${to.id}, ${now}, ${now + limits.productMoveMs}
      WHERE NOT EXISTS (SELECT 1 FROM product_moves WHERE product_id = ${productId})
        AND EXISTS (
          SELECT 1 FROM products
          WHERE id = ${productId} AND account_id = ${owner.id} AND deleted_at IS NULL
        )`),
    step(env, 'offered', owner, product, { from: owner.email, to: email }, now),
  ])
  if (inserted.meta.changes === 0) {
    throw new Refusal(
      409,
      'move_waiting',
      'This product already waits for another account to accept it. Cancel that first.',
    )
  }
  return readMove(env, productId, now)
}

/** The owner takes it back while it waits. */
export async function cancelMove(
  env: Bindings,
  productId: string,
  owner: SessionAccount,
  now: number,
): Promise<void> {
  const db = getDb(env)
  const [product, move] = await Promise.all([
    findProduct(env, productId),
    readMove(env, productId, now),
  ])
  const none = notFound('No move of this product waits any more.')
  if (!move) throw none
  const [removed] = await db.batch([
    db
      .delete(productMoves)
      .where(and(eq(productMoves.productId, productId), waits(now))),
    step(
      env,
      'offer_cancelled',
      owner,
      product,
      { from: owner.email, to: move.to },
      now,
    ),
  ])
  if (removed.meta.changes === 0) throw none
}

/** The products that wait for this account, with who offers each. */
function offersTo(env: Bindings, accountId: string, now: number) {
  return getDb(env)
    .select({
      id: productMoves.id,
      productId: products.id,
      productName: products.name,
      from: accounts.email,
      expiresAt: productMoves.expiresAt,
    })
    .from(productMoves)
    .innerJoin(products, eq(products.id, productMoves.productId))
    .innerJoin(accounts, eq(accounts.id, products.accountId))
    .where(
      and(
        eq(productMoves.toAccountId, accountId),
        waits(now),
        isNull(products.deletedAt),
      ),
    )
    .orderBy(productMoves.createdAt)
}

export async function listOffers(
  env: Bindings,
  accountId: string,
  now: number,
) {
  return (await offersTo(env, accountId, now)).map((row) => ({
    id: row.id,
    product_name: row.productName,
    from: row.from,
    expires_at: isoTime(row.expiresAt),
  }))
}

/** One answer for every other case, so nobody learns of a move that is not for them. */
const noOffer = notFound(
  'This product is no longer offered to you. The offer was cancelled, answered, or older than 7 days.',
)

async function findOffer(
  env: Bindings,
  accountId: string,
  moveId: string,
  now: number,
) {
  const offer = (await offersTo(env, accountId, now)).find(
    (one) => one.id === moveId,
  )
  if (!offer) throw noOffer
  return offer
}

/** The product belongs to `account` from here on, in one batch with its row in the log. */
export async function acceptMove(
  env: Bindings,
  account: SessionAccount,
  moveId: string,
  now: number,
) {
  const offer = await findOffer(env, account.id, moveId, now)
  const db = getDb(env)
  const [moved] = await db.batch([
    db
      .update(products)
      .set({ accountId: account.id, updatedAt: now })
      .where(
        and(
          eq(products.id, offer.productId),
          isNull(products.deletedAt),
          // Asked again: the owner may cancel at this moment.
          sql`EXISTS (SELECT 1 FROM product_moves WHERE id = ${moveId})`,
        ),
      ),
    step(
      env,
      'moved',
      account,
      { id: offer.productId, name: offer.productName },
      { from: offer.from, to: account.email },
      now,
    ),
    db
      .delete(productMoves)
      .where(and(eq(productMoves.id, moveId), sql`changes() > 0`)),
  ])
  if (moved.meta.changes === 0) throw noOffer
  return { product_id: offer.productId }
}

export async function declineMove(
  env: Bindings,
  account: SessionAccount,
  moveId: string,
  now: number,
): Promise<void> {
  const offer = await findOffer(env, account.id, moveId, now)
  const db = getDb(env)
  const [removed] = await db.batch([
    db.delete(productMoves).where(eq(productMoves.id, moveId)),
    step(
      env,
      'offer_declined',
      account,
      { id: offer.productId, name: offer.productName },
      { from: offer.from, to: account.email },
      now,
    ),
  ])
  if (removed.meta.changes === 0) throw noOffer
}
