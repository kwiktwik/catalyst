import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { getDb } from './db/client'
import {
  approvals,
  changes,
  deliveries,
  events,
  flowHoldouts,
  flowRunSteps,
  flowRuns,
  messageEventLog,
  messageEvents,
  profiles,
  providerResumes,
} from './db/schema'
import type { Bindings } from './env'
import { everyIdOf } from './merges'
import { type Actor, recordChange } from './services/changes'

export type DeletedUser = {
  profiles: number
  events: number
  deliveries: number
}

/** The events about the user, of those still to post or of those kept for the list. */
function eventRemovals(
  env: Bindings,
  table: typeof messageEvents | typeof messageEventLog,
  productId: string,
  userId: string,
) {
  const db = getDb(env)
  const ids = everyIdOf(productId, userId)
  const named = and(
    eq(table.productId, productId),
    isNotNull(table.body),
    sql`EXISTS (SELECT 1 FROM json_each(${table.body}, '$.user_ids') j WHERE j.value IN ${ids})`,
  )
  return [
    db
      .delete(table)
      .where(
        and(eq(table.productId, productId), sql`${table.userId} IN ${ids}`),
      ),
    // The events of a STOP from an address several users share name them all.
    db
      .delete(table)
      .where(
        and(
          named,
          sql`NOT EXISTS (SELECT 1 FROM json_each(${table.body}, '$.user_ids') j WHERE j.value NOT IN ${ids})`,
        ),
      ),
    db
      .update(table)
      .set({
        body: sql`json_set(${table.body}, '$.user_ids', (
          SELECT json_group_array(j.value) FROM json_each(${table.body}, '$.user_ids') j WHERE j.value NOT IN ${ids}
        ))`,
      })
      .where(named),
  ] as const
}

/** The statements that remove a user, by every id they ever had. The last ones keep what was changed about the user, and what agents asked for, without saying whom. */
function removals(env: Bindings, productId: string, userId: string) {
  const db = getDb(env)
  const ids = everyIdOf(productId, userId)
  const of = (
    table:
      | typeof deliveries
      | typeof events
      | typeof profiles
      | typeof flowRuns
      | typeof flowRunSteps
      | typeof flowHoldouts
      | typeof providerResumes,
  ) => and(eq(table.productId, productId), sql`${table.userId} IN ${ids}`)
  return [
    db.delete(deliveries).where(of(deliveries)),
    db.delete(events).where(of(events)),
    db.delete(profiles).where(of(profiles)),
    db.delete(flowRunSteps).where(of(flowRunSteps)),
    db.delete(flowRuns).where(of(flowRuns)),
    db.delete(flowHoldouts).where(of(flowHoldouts)),
    ...eventRemovals(env, messageEvents, productId, userId),
    ...eventRemovals(env, messageEventLog, productId, userId),
    db.delete(providerResumes).where(of(providerResumes)),
    db
      .update(changes)
      .set({ userId: null, details: null })
      .where(
        and(eq(changes.productId, productId), sql`${changes.userId} IN ${ids}`),
      ),
    // Without its input an approval that still waits can no longer run.
    db
      .update(approvals)
      .set({ userId: null, input: null, result: null })
      .where(
        and(
          eq(approvals.productId, productId),
          sql`(${approvals.userId} IN ${ids} OR (${approvals.action} = 'merge_people'
            AND ${approvals.input}->>'into_user_id' IN ${ids}))`,
        ),
      ),
  ] as const
}

/**
 * Removes one user of one product: profile, events, deliveries and where they
 * are in flows, in one batch, so a delivery that was waiting has no row left to
 * claim and is never sent. `suppressions` rows stay: a person who unsubscribed
 * is still not messaged if the customer sends them again. So do the rows of
 * `user_merges`: an old id then still finds that unsubscribe. Any id the person
 * ever had deletes them. A second call removes nothing.
 * With an `actor` the log says that someone was deleted, but not who.
 */
export async function deleteUser(
  env: Bindings,
  productId: string,
  userId: string,
  actor: Actor | null,
): Promise<DeletedUser> {
  const db = getDb(env)
  const statements = removals(env, productId, userId)
  const [ofDeliveries, ofEvents, ofProfiles] = actor
    ? (
        await db.batch([
          recordChange(
            env,
            {
              productId,
              actor,
              action: 'deleted',
              target: 'user',
              now: Date.now(),
            },
            // Asked before the rows go.
            sql.join(
              ['profiles', 'events', 'deliveries', 'flow_runs'].map(
                (table) =>
                  sql`EXISTS (SELECT 1 FROM ${sql.identifier(table)} WHERE product_id = ${productId} AND user_id IN ${everyIdOf(productId, userId)})`,
              ),
              sql` OR `,
            ),
          ),
          ...statements,
        ])
      ).slice(1)
    : await db.batch(statements)
  return {
    profiles: ofProfiles?.meta.changes ?? 0,
    events: ofEvents?.meta.changes ?? 0,
    deliveries: ofDeliveries?.meta.changes ?? 0,
  }
}
