import type { Bindings } from '../env'
import { currentId } from '../merges'

export type Traits = Record<string, unknown>

/** The keys of `traits` whose value is not `null`: what a new profile starts with. */
function withoutNulls(traits: Traits): Traits {
  return Object.fromEntries(
    Object.entries(traits).filter(([, value]) => value !== null),
  )
}

/**
 * The user id `?2` was merged into another person after the call that brings
 * these traits came in (`?6`): that person's own values win.
 */
const fromBeforeMerge = `EXISTS (SELECT 1 FROM user_merges m
  WHERE m.product_id = ?1 AND m.user_id = ?2 AND m.merged_at >= ?6)`

/**
 * Merges the existing traits with the patch (`?4`) key by key at the top level:
 * a key in the patch replaces the stored one, a `null` removes it, other keys stay.
 * One statement, so two writers to the same profile cannot lose each other's keys.
 * `json_each` gives strings as SQL text and objects, arrays and booleans as JSON.
 */
const mergeSql = `
INSERT INTO profiles (product_id, user_id, traits, created_at, updated_at)
VALUES (?1, ${currentId('?1', '?2')}, ?3, ?5, ?5)
ON CONFLICT (product_id, user_id) DO UPDATE SET
  traits = (
    SELECT json_group_object(key, CASE type
      WHEN 'true' THEN json('true')
      WHEN 'false' THEN json('false')
      WHEN 'object' THEN json(value)
      WHEN 'array' THEN json(value)
      ELSE value END)
    FROM (
      SELECT key, type, value FROM json_each(profiles.traits)
      WHERE key NOT IN (SELECT key FROM json_each(?4)) OR ${fromBeforeMerge}
      UNION ALL
      SELECT key, type, value FROM json_each(?4) WHERE type <> 'null'
        AND NOT (${fromBeforeMerge} AND key IN (SELECT key FROM json_each(profiles.traits)))
    )
  ),
  updated_at = ?5`

/**
 * One statement that makes sure the profile exists and, when `traits` is given,
 * merges it. Safe to run twice: the second run writes the same traits. For an
 * id that was merged it is the profile of the person it is part of.
 */
export function upsertProfile(
  env: Bindings,
  productId: string,
  userId: string,
  traits: Traits | null,
  now: number,
  /** When the call that brought the traits came in, when that was not just now. */
  receivedAt: number | null = null,
): D1PreparedStatement {
  if (traits == null) {
    return env.DB.prepare(
      `INSERT INTO profiles (product_id, user_id, traits, created_at, updated_at)
       VALUES (?1, ${currentId('?1', '?2')}, '{}', ?3, ?3)
       ON CONFLICT (product_id, user_id) DO NOTHING`,
    ).bind(productId, userId, now)
  }
  return env.DB.prepare(mergeSql).bind(
    productId,
    userId,
    JSON.stringify(withoutNulls(traits)),
    JSON.stringify(traits),
    now,
    receivedAt,
  )
}
