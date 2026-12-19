import { z } from 'zod'
import type { Bindings } from './env'
import { writeMeta } from './pipeline/heartbeat'
import { pingMessage, pingMetaKey } from './pipeline/ping'

const typedMessage = z.object({ type: z.string() })

export async function handleQueue(
  batch: MessageBatch,
  env: Bindings,
): Promise<void> {
  for (const message of batch.messages) {
    const ping = pingMessage.safeParse(message.body)
    if (ping.success) {
      const key = pingMetaKey(batch.queue)
      if (key == null) {
        console.log(
          JSON.stringify({
            event: 'queue_ping_unknown',
            queue: batch.queue,
          }),
        )
        message.ack()
        continue
      }
      try {
        await writeMeta(env, key, Date.now())
      } catch (error) {
        console.log(
          JSON.stringify({
            event: 'queue_ping_failed',
            queue: batch.queue,
            message: error instanceof Error ? error.message : 'unknown',
          }),
        )
        message.retry()
        continue
      }
      message.ack()
      continue
    }

    const parsed = typedMessage.safeParse(message.body)
    console.log(
      JSON.stringify({
        event: 'queue_message_ignored',
        queue: batch.queue,
        type: parsed.success ? parsed.data.type : 'invalid',
      }),
    )
    message.ack()
  }
}
