import type { Bindings } from './env'

export type DeletedUser = {
  profiles: number
  events: number
  deliveries: number
}

/**
 * Removes one user of one product: profile, events and deliveries, in one
 * batch, so a delivery that was waiting has no row left to claim and is never
 * sent. `suppressions` rows stay: a person who unsubscribed is still not
 * messaged if the customer sends them again. A second call removes nothing.
 */
export async function deleteUser(
  env: Bindings,
  productId: string,
  userId: string,
): Promise<DeletedUser> {
  const [deliveries, events, profiles] = await env.DB.batch(
    ['deliveries', 'events', 'profiles'].map((table) =>
      env.DB.prepare(
        `DELETE FROM ${table} WHERE product_id = ?1 AND user_id = ?2`,
      ).bind(productId, userId),
    ),
  )
  return {
    profiles: profiles?.meta.changes ?? 0,
    events: events?.meta.changes ?? 0,
    deliveries: deliveries?.meta.changes ?? 0,
  }
}
