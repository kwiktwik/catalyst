import { z } from 'zod'

export const pingMessage = z.object({
  type: z.literal('ping'),
})

/** Queue names declared in wrangler.jsonc. Keep these in step with that file. */
export const eventsQueueName = 'catalyst-events'
export const sendsQueueName = 'catalyst-sends'

const pingKeys: Record<string, string> = {
  [eventsQueueName]: 'queue_events_last_ping_at',
  [sendsQueueName]: 'queue_sends_last_ping_at',
}

export function pingMetaKey(queueName: string): string | null {
  return pingKeys[queueName] ?? null
}
