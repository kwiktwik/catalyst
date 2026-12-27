import { z } from 'zod'
import type { Bindings } from './env'
import { deliveryMessage } from './pipeline/deliveries'
import { dispatch } from './pipeline/dispatch'
import { eventMessage } from './pipeline/event-message'
import { decideFlows, flowEventMessage } from './pipeline/flow-events'
import { advanceRun, runMessage } from './pipeline/flow-runs'
import { writeMeta } from './pipeline/heartbeat'
import {
  messageEventsMessage,
  postMessageEvents,
} from './pipeline/message-events'
import { pingMessage, pingMetaKey } from './pipeline/ping'
import { processEvent } from './pipeline/process-event'
import { applyReceipts, receiptsMessage } from './pipeline/receipts'
import { previewOn } from './preview'

const flowWork = z.discriminatedUnion('type', [flowEventMessage, runMessage])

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

    const event = eventMessage.safeParse(message.body)
    if (event.success) {
      try {
        await processEvent(env, event.data, Date.now())
      } catch (error) {
        // Not acked: Cloudflare redelivers it, and after max_retries moves it to catalyst-dlq.
        console.log(
          JSON.stringify({
            event: 'queue_event_failed',
            product_id: event.data.product_id,
            event_id: event.data.event_id,
            attempts: message.attempts,
            message: error instanceof Error ? error.message : 'unknown',
          }),
        )
        message.retry()
        continue
      }
      message.ack()
      continue
    }

    const flow = flowWork.safeParse(message.body)
    if (flow.success) {
      // With flows off nothing is looked at: the cron finds the run again once they are on.
      if (!previewOn(env, 'flows')) {
        message.ack()
        continue
      }
      const { data } = flow
      try {
        if (data.type === 'run') await advanceRun(env, data.id, Date.now())
        else await decideFlows(env, data, Date.now())
      } catch (error) {
        // Redelivery is safe: an event is decided once, and a run leaves each step once.
        console.log(
          JSON.stringify({
            ...data,
            event: 'queue_flow_failed',
            attempts: message.attempts,
            message: error instanceof Error ? error.message : 'unknown',
          }),
        )
        message.retry()
        continue
      }
      message.ack()
      continue
    }

    const delivery = deliveryMessage.safeParse(message.body)
    if (delivery.success) {
      try {
        await dispatch(env, delivery.data.id, Date.now())
      } catch (error) {
        // Redelivery is safe: dispatch claims only a `queued` row, once.
        console.log(
          JSON.stringify({
            event: 'queue_delivery_failed',
            delivery_id: delivery.data.id,
            attempts: message.attempts,
            message: error instanceof Error ? error.message : 'unknown',
          }),
        )
        message.retry()
        continue
      }
      message.ack()
      continue
    }

    const receipts = receiptsMessage.safeParse(message.body)
    if (receipts.success) {
      try {
        await applyReceipts(env, receipts.data, Date.now())
      } catch (error) {
        // Safe to run twice: each receipt writes the same times again.
        console.log(
          JSON.stringify({
            event: 'queue_receipts_failed',
            product_id: receipts.data.product_id,
            attempts: message.attempts,
            message: error instanceof Error ? error.message : 'unknown',
          }),
        )
        message.retry()
        continue
      }
      message.ack()
      continue
    }

    const events = messageEventsMessage.safeParse(message.body)
    if (events.success) {
      const { product_id: productId } = events.data
      try {
        await postMessageEvents(env, productId, Date.now())
      } catch (error) {
        // Not retried here: the cron finds the events again once their lease runs out.
        console.log(
          JSON.stringify({
            event: 'queue_message_events_failed',
            product_id: productId,
            message: error instanceof Error ? error.message : 'unknown',
          }),
        )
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
