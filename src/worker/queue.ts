import { z } from 'zod'
import type { Bindings } from './env'
import { limits } from './limits'
import { deliveryMessage, peopleOf } from './pipeline/deliveries'
import { dispatch } from './pipeline/dispatch'
import { eventMessage } from './pipeline/event-message'
import { decideFlows, flowEventMessage } from './pipeline/flow-events'
import { advanceRun, runMessage } from './pipeline/flow-runs'
import { writeMeta } from './pipeline/heartbeat'
import { continueMerge, mergeMessage } from './pipeline/merge'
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

type Send = { message: Message; id: string }

/**
 * One batch. A batch of `catalyst-events` is handled in order: two events of
 * one person may stand in it. In a batch of `catalyst-sends` the deliveries go
 * out side by side (`sendAll`). Before them come pings and receipts, so an
 * unsubscribe in a receipt counts for the sends beside it; after them come the
 * message events, whose posts are side by side already.
 */
export async function handleQueue(
  batch: MessageBatch,
  env: Bindings,
): Promise<void> {
  const inOrder: Message[] = []
  const sends: Send[] = []
  const posts: Message[] = []
  for (const message of batch.messages) {
    const delivery = deliveryMessage.safeParse(message.body)
    if (delivery.success) sends.push({ message, id: delivery.data.id })
    else if (messageEventsMessage.safeParse(message.body).success) {
      posts.push(message)
    } else inOrder.push(message)
  }
  for (const message of inOrder) await handleMessage(message, batch.queue, env)
  await sendAll(sends, env)
  for (const message of posts) await handleMessage(message, batch.queue, env)
}

/**
 * The deliveries of a batch, `limits.sendsAtOnce` at a time, so one provider
 * call that hangs does not hold up the others. Those of one person go one after
 * the other, in the order of the batch.
 */
async function sendAll(sends: Send[], env: Bindings): Promise<void> {
  const lanes = await byPerson(sends, env)
  const work = async () => {
    for (let lane = lanes.shift(); lane; lane = lanes.shift()) {
      for (const send of lane) await sendOne(send, env)
    }
  }
  await Promise.all(Array.from({ length: limits.sendsAtOnce }, work))
}

async function byPerson(sends: Send[], env: Bindings): Promise<Send[][]> {
  if (sends.length < 2) return [sends]
  let people = new Map<string, string>()
  try {
    people = await peopleOf(
      env,
      sends.map(({ id }) => id),
    )
  } catch (error) {
    // Nobody is known, so all go in one lane: slower, and still in order.
    console.log(
      JSON.stringify({
        event: 'queue_people_failed',
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
  }
  const lanes = new Map<string, Send[]>()
  for (const send of sends) {
    const person = people.get(send.id) ?? ''
    const lane = lanes.get(person)
    if (lane) lane.push(send)
    else lanes.set(person, [send])
  }
  return [...lanes.values()]
}

/** One delivery with its own ack or retry. Never throws, so it cannot touch the others. */
async function sendOne({ message, id }: Send, env: Bindings): Promise<void> {
  try {
    await dispatch(env, id, Date.now())
  } catch (error) {
    // Redelivery is safe: dispatch claims only a `queued` row, once.
    console.log(
      JSON.stringify({
        event: 'queue_delivery_failed',
        delivery_id: id,
        attempts: message.attempts,
        message: error instanceof Error ? error.message : 'unknown',
      }),
    )
    message.retry()
    return
  }
  message.ack()
}

/** Any message but a delivery. */
async function handleMessage(
  message: Message,
  queue: string,
  env: Bindings,
): Promise<void> {
  const ping = pingMessage.safeParse(message.body)
  if (ping.success) {
    const key = pingMetaKey(queue)
    if (key == null) {
      console.log(
        JSON.stringify({
          event: 'queue_ping_unknown',
          queue,
        }),
      )
      message.ack()
      return
    }
    try {
      await writeMeta(env, key, Date.now())
    } catch (error) {
      console.log(
        JSON.stringify({
          event: 'queue_ping_failed',
          queue,
          message: error instanceof Error ? error.message : 'unknown',
        }),
      )
      message.retry()
      return
    }
    message.ack()
    return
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
      return
    }
    message.ack()
    return
  }

  const flow = flowWork.safeParse(message.body)
  if (flow.success) {
    // With flows off nothing is looked at: the cron finds the run again once they are on.
    if (!previewOn(env, 'flows')) {
      message.ack()
      return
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
      return
    }
    message.ack()
    return
  }

  const merge = mergeMessage.safeParse(message.body)
  if (merge.success) {
    try {
      await continueMerge(env, merge.data.id, Date.now())
    } catch (error) {
      // Safe to run twice: it moves what still has the old id.
      console.log(
        JSON.stringify({
          event: 'queue_merge_failed',
          merge_id: merge.data.id,
          attempts: message.attempts,
          message: error instanceof Error ? error.message : 'unknown',
        }),
      )
      message.retry()
      return
    }
    message.ack()
    return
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
      return
    }
    message.ack()
    return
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
    return
  }

  const parsed = typedMessage.safeParse(message.body)
  console.log(
    JSON.stringify({
      event: 'queue_message_ignored',
      queue,
      type: parsed.success ? parsed.data.type : 'invalid',
    }),
  )
  message.ack()
}
