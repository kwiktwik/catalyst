import { z } from 'zod'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import type { Bindings } from '../env'
import { isoTime } from '../http'
import { limits } from '../limits'
import { type Actor, recordChange } from './changes'

/** Making a product: on the Products screen, or while a person's first agent signs in. */

export const productBody = z.object({
  name: z
    .string({ error: 'Enter a name.' })
    .trim()
    .min(limits.productName.min, { error: 'Enter a name.' })
    .max(limits.productName.max, {
      error: `Use a name of at most ${limits.productName.max} characters.`,
    }),
})

type ProductRow = typeof products.$inferSelect

export function productJson(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    created_at: isoTime(row.createdAt),
    updated_at: isoTime(row.updatedAt),
  }
}

export async function createProduct(
  env: Bindings,
  actor: Actor,
  name: string,
): Promise<ProductRow> {
  const now = Date.now()
  const row: ProductRow = {
    id: `prod_${crypto.randomUUID()}`,
    accountId: actor.id,
    name,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    sensitiveKeys: null,
    eventDays: null,
    messageDays: null,
  }
  await getDb(env).batch([
    getDb(env).insert(products).values(row),
    recordChange(env, {
      productId: row.id,
      actor,
      action: 'created',
      target: 'product',
      targetId: row.id,
      details: { name: row.name },
      now,
    }),
  ])
  return row
}
