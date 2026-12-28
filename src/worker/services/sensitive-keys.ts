import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { readSensitive } from '../sensitive'
import { type Actor, recordChange } from './changes'
import { Refusal } from './refusal'

/** The list of sensitive values on the Settings screen. What it does: `sensitive.ts`. */

const { items, chars } = limits.sensitiveKeys

const paths = z.array(
  z
    .string({ error: 'Send each value as text.' })
    .trim()
    .max(chars, { error: `Use at most ${chars} characters for each value.` })
    .regex(/^(properties|traits)\.[^\p{Cc}]+$/u, {
      error:
        'Start each value with properties. or traits., like properties.card_number or traits.phone.',
    }),
  { error: 'Send the values as a list.' },
)

export const sensitiveKeysBody = z.object({
  keys: paths
    .transform((keys) => [...new Set(keys)])
    .refine((keys) => keys.length <= items, {
      error: `List at most ${items} values.`,
    }),
  /** The list the person started from, so nobody takes off what somebody else just put on. */
  before: z.array(z.string(), { error: 'Send the list you read as "before".' }),
})

export async function readSensitiveKeys(
  env: Bindings,
  productId: string,
): Promise<readonly string[]> {
  return (await readSensitive(env, productId)).keys
}

export async function setSensitiveKeys(
  env: Bindings,
  productId: string,
  actor: Actor,
  { keys, before }: z.output<typeof sensitiveKeysBody>,
): Promise<readonly string[]> {
  const now = Date.now()
  const db = getDb(env)
  const added = keys.filter((key) => !before.includes(key))
  const removed = before.filter((key) => !keys.includes(key))
  const stored = (list: string[]) =>
    list.length === 0 ? null : JSON.stringify(list)
  if (added.length > 0 || removed.length > 0) {
    const [changed] = await db.batch([
      db
        .update(products)
        .set({ sensitiveKeys: stored(keys), updatedAt: now })
        .where(
          sql`${products.id} = ${productId} AND ${products.sensitiveKeys} IS ${stored(before)}`,
        ),
      recordChange(env, {
        productId,
        actor,
        action: 'edited',
        target: 'product',
        targetId: productId,
        details: {
          fields: ['sensitive_keys'],
          ...(added.length > 0 ? { added } : {}),
          ...(removed.length > 0 ? { removed } : {}),
        },
        now,
      }),
    ])
    if (changed.meta.changes === 0) {
      throw new Refusal(
        409,
        'list_changed',
        'Somebody changed this list after you opened it, so nothing was saved. Load the page again.',
      )
    }
  }
  return readSensitiveKeys(env, productId)
}
