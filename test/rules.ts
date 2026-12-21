import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from 'cloudflare:test'
import { call } from './api'
import { channelsPath, connectWebhookOk } from './channels'
import { consume, type Ingest, newIngest, RecordingQueue } from './ingest'
import { type Receiver, startReceiver } from './receiver'
import worker from './worker-entry'

/**
 * Helpers for the rules and immediate-send tests (KWIK-1726). Both queues
 * are recording queues: `/v1/track` fills `events`, the events consumer
 * fills `sends`, and a test hands each batch to the Worker's own `queue`
 * handler when it chooses.
 */

export type SendIngest = Ingest & { sends: RecordingQueue }

/** A new account with one product, a write key, and recording `EVENTS` and `SENDS`. */
export async function newSendIngest(): Promise<SendIngest> {
  const ingest = await newIngest()
  const sends = new RecordingQueue()
  ingest.env = { ...ingest.env, SENDS: sends as unknown as Queue }
  return { ...ingest, sends }
}

export type Setup = SendIngest & { channelId: string; receiver: Receiver }

/**
 * `newSendIngest` plus a connected webhook channel. The receiver answers
 * `200`; the connect ping is cleared, so `receiver.received` holds sends only.
 */
export async function newWebhookSetup(): Promise<Setup> {
  const receiver = startReceiver(200)
  const ingest = await newSendIngest()
  const channel = await connectWebhookOk(ingest.session, ingest.productId)
  receiver.received.length = 0
  return { ...ingest, channelId: channel.id, receiver }
}

export type RuleBody = {
  name?: string
  event_name: string
  conditions?: unknown[]
  channel_id: string
  message?: Record<string, unknown>
  enabled?: boolean
  wait_seconds?: number
  unless_event?: string | null
}

export type RuleJson = {
  id: string
  name: string
  event_name: string
  enabled: boolean
  channel_id: string
}

export function rulesPath(productId: string, ruleId?: string): string {
  const base = `/api/products/${productId}/rules`
  return ruleId ? `${base}/${ruleId}` : base
}

export async function createRuleOk(
  ingest: Pick<Ingest, 'session' | 'productId'>,
  body: RuleBody,
): Promise<RuleJson> {
  const response = await call('POST', rulesPath(ingest.productId), {
    session: ingest.session,
    body: { name: 'Welcome', ...body },
  })
  if (response.status !== 201) {
    throw new Error(
      `create rule answered ${response.status}: ${await response.text()}`,
    )
  }
  return ((await response.json()) as { rule: RuleJson }).rule
}

export async function patchRule(
  ingest: Pick<Ingest, 'session' | 'productId'>,
  ruleId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return call('PATCH', rulesPath(ingest.productId, ruleId), {
    session: ingest.session,
    body,
  })
}

export async function deleteRule(
  ingest: Pick<Ingest, 'session' | 'productId'>,
  ruleId: string,
): Promise<Response> {
  return call('DELETE', rulesPath(ingest.productId, ruleId), {
    session: ingest.session,
  })
}

export async function removeChannel(
  ingest: Pick<Ingest, 'session' | 'productId'>,
  channelId: string,
): Promise<Response> {
  return call('DELETE', channelsPath(ingest.productId, channelId), {
    session: ingest.session,
  })
}

let sendsCounter = 0

/** Hands these bodies to the Worker's `queue` handler as one `catalyst-sends` batch. */
export async function consumeSends(
  bodies: unknown[],
  consumerEnv: Cloudflare.Env = env,
) {
  const batch = createMessageBatch(
    'catalyst-sends',
    bodies.map((body) => ({
      id: `send-${++sendsCounter}`,
      timestamp: new Date(),
      body,
      attempts: 1,
    })),
  )
  const ctx = createExecutionContext()
  await worker.queue(batch, consumerEnv)
  return getQueueResult(batch, ctx)
}

/** The events `/v1/track` queued, through the events consumer; returns the sends it published. */
export async function drainEvents(ingest: SendIngest): Promise<unknown[]> {
  const { result } = await consume(ingest.queue.take(), ingest.env)
  if (result.retryMessages.length > 0) {
    throw new Error(`events consumer retried ${result.retryMessages.length}`)
  }
  return ingest.sends.take()
}

/** Both queues, in order: every queued event, then every send it published. */
export async function drainAll(ingest: SendIngest) {
  const published = await drainEvents(ingest)
  if (published.length > 0) await consumeSends(published, ingest.env)
  return published
}

export type DeliveryRow = {
  id: string
  product_id: string
  rule_id: string
  event_id: string
  user_id: string
  channel_id: string
  status: string
  reason: string | null
  attempts: number
  due_at: number | null
  lease_until: number | null
  to_address: string | null
  rendered: string | null
  provider_message_id: string | null
  last_error: string | null
  sent_at: number | null
  created_at: number
}

/** The product's rows in D1 `deliveries`, read directly. */
export async function deliveryRows(productId: string): Promise<DeliveryRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM deliveries WHERE product_id = ? ORDER BY created_at, id',
  )
    .bind(productId)
    .all<DeliveryRow>()
  return results
}

/** The JSON body the webhook kind POSTed. */
export function sentBody(receiver: Receiver, index = 0) {
  const received = receiver.received[index]
  if (!received) throw new Error(`the receiver holds no request ${index}`)
  return JSON.parse(received.body) as {
    delivery_id: string
    text: string | null
    event: { event_id: string; name: string }
    user: { id: string }
  }
}

/** A fresh `event_id` for one test. */
export function newEventId(): string {
  return `evt_${crypto.randomUUID()}`
}

/** `dlv_` + the first 32 hex of SHA-256(`rule_id:event_id`), computed from the PRD, not from product code. */
export async function expectedDeliveryId(
  ruleId: string,
  eventId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${ruleId}:${eventId}`),
  )
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  return `dlv_${hex.slice(0, 32)}`
}
