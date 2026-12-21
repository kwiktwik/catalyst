import { z } from 'zod'

const jsonObject = z.record(z.string(), z.unknown())

/**
 * What `/v1/track` puts on `catalyst-events`. Times are UTC milliseconds;
 * `occurred_at` is already filled and clamped (see `eventTimes`).
 */
export const eventMessage = z.object({
  type: z.literal('event'),
  product_id: z.string().min(1),
  event_id: z.string().min(1),
  name: z.string().min(1),
  user_id: z.string().min(1),
  occurred_at: z.number().int(),
  received_at: z.number().int(),
  properties: jsonObject,
  traits: jsonObject.nullable(),
})

export type EventMessage = z.infer<typeof eventMessage>

/**
 * `occurred_at` missing means `received_at`; an `occurred_at` after
 * `received_at` (a clock ahead of ours) is stored as `received_at`.
 */
export function eventTimes(
  occurredAt: number | null,
  receivedAt: number,
): { occurredAt: number; receivedAt: number } {
  return {
    occurredAt:
      occurredAt == null || occurredAt > receivedAt ? receivedAt : occurredAt,
    receivedAt,
  }
}
