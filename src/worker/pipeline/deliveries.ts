import { z } from 'zod'
import { sha256Hex } from '../crypto'
import type { Bindings } from '../env'

/** `dlv_` + the first 32 hex of SHA-256(`rule_id:event_id`). The same rule and event always give the same id. */
export async function deliveryId(
  ruleId: string,
  eventId: string,
): Promise<string> {
  return `dlv_${(await sha256Hex(`${ruleId}:${eventId}`)).slice(0, 32)}`
}

/** What the events consumer and the cron (`tick`) put on `catalyst-sends`. */
export const deliveryMessage = z.object({
  type: z.literal('delivery'),
  id: z.string().min(1),
})

export type DeliveryMessage = z.infer<typeof deliveryMessage>

/** Whose message each delivery is: a key per product and user id. A row that is gone is left out. */
export async function peopleOf(
  env: Bindings,
  ids: string[],
): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare(
    `SELECT id, product_id, user_id FROM deliveries
     WHERE id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify(ids))
    .all<{ id: string; product_id: string; user_id: string }>()
  return new Map(
    results.map((row) => [
      row.id,
      JSON.stringify([row.product_id, row.user_id]),
    ]),
  )
}
