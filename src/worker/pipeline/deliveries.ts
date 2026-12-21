import { z } from 'zod'
import { sha256Hex } from '../crypto'

/** `dlv_` + the first 32 hex of SHA-256(`rule_id:event_id`). The same rule and event always give the same id. */
export async function deliveryId(
  ruleId: string,
  eventId: string,
): Promise<string> {
  return `dlv_${(await sha256Hex(`${ruleId}:${eventId}`)).slice(0, 32)}`
}

/** What the events consumer (and, from stage 11, the cron) puts on `catalyst-sends`. */
export const deliveryMessage = z.object({
  type: z.literal('delivery'),
  id: z.string().min(1),
})

export type DeliveryMessage = z.infer<typeof deliveryMessage>
