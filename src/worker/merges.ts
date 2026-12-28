import { type SQL, sql } from 'drizzle-orm'
import type { Bindings } from './env'

/**
 * User ids that are one person (docs/MERGE.md). A row in `user_merges` says that
 * an old id is part of another one. Rows are stored for the id a person has now;
 * after a merge those of the old id move there, the ones a decision needs at
 * once and the rest page by page (`pipeline/merge.ts`).
 *
 * So whatever writes a row for a user id asks here in the same statement, or a
 * merge in between would leave it with the old id for good. And whatever decides
 * by a person's events, runs or messages reads all of `idsOfPerson`.
 *
 * `product` and `user` are SQL expressions; a column needs its table's name.
 */

/** SQL: the id the person has now. The id itself when it was never merged. */
export const currentId = (product: string, user: string): string =>
  `coalesce((SELECT cm.into_user_id FROM user_merges cm
    WHERE cm.product_id = ${product} AND cm.user_id = ${user}), ${user})`

/** SQL, for `IN`: the id the person has now, and the old ones some of their rows still have. */
export const idsOfPerson = (product: string, user: string): string =>
  `(SELECT ${currentId(product, user)} UNION ALL
    SELECT im.user_id FROM user_merges im
    WHERE im.product_id = ${product} AND im.into_user_id = ${currentId(product, user)} AND im.finished_at IS NULL)`

/** The same as `currentId`, for a statement of drizzle. */
export const currentIdOf = (productId: string, userId: string): SQL<string> =>
  sql`coalesce((SELECT cm.into_user_id FROM user_merges cm
    WHERE cm.product_id = ${productId} AND cm.user_id = ${userId}), ${userId})`

/** For `IN` in drizzle: every id the person ever had, for what is said or removed about them. */
export const everyIdOf = (productId: string, userId: string): SQL =>
  sql`(SELECT ${currentIdOf(productId, userId)} UNION ALL
    SELECT im.user_id FROM user_merges im
    WHERE im.product_id = ${productId} AND im.into_user_id = ${currentIdOf(productId, userId)})`

/** The ids these users have now, each once. */
export async function currentUserIds(
  env: Bindings,
  productId: string,
  userIds: string[],
): Promise<string[]> {
  if (userIds.length === 0) return []
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT ${currentId('?1', 'u.value')} AS id FROM json_each(?2) u`,
  )
    .bind(productId, JSON.stringify(userIds))
    .all<{ id: string }>()
  return results.map((row) => row.id)
}

/** The id this user has now. */
export async function currentUserId(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<string> {
  const [id] = await currentUserIds(env, productId, [userId])
  return id ?? userId
}
