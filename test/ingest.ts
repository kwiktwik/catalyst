import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from 'cloudflare:test'
import { previewOn } from '../src/worker/preview'
import { call, createKeyOk, createProduct, login } from './api'
import worker from './worker-entry'

/**
 * Stands in for the `EVENTS` producer and keeps what `/v1/track` sent, so a
 * test can count the messages and hand them to the consumer when it chooses.
 * Like the real binding, `send` resolves to nothing.
 */
export class RecordingQueue {
  readonly sent: unknown[] = []

  async send(body: unknown): Promise<void> {
    this.sent.push(structuredClone(body))
  }

  async sendBatch(messages: Iterable<{ body: unknown }>): Promise<void> {
    for (const message of messages)
      this.sent.push(structuredClone(message.body))
  }

  /** Takes everything sent so far; the next call starts empty. */
  take(): unknown[] {
    return this.sent.splice(0)
  }
}

export type Ingest = {
  session: string
  productId: string
  key: string
  queue: RecordingQueue
  env: Cloudflare.Env
}

/** A new account with one product, one live write key and a recording queue. */
/**
 * In the project `flows-live` of `vitest.config.ts` the send-once and queue
 * suites run once more, each product with flows live on the same events as its
 * rules. People go through them, and they send nothing the suites would count.
 */
async function publishFlows(session: string, productId: string) {
  const flowsPath = `/api/products/${productId}/flows`
  for (const event of ['signed_up', 'cart_abandoned', 'order_paid']) {
    const created = await call('POST', flowsPath, {
      session,
      body: {
        name: event,
        draft: {
          trigger: { event },
          entry: 'every_time',
          exit_events: ['app_opened'],
          steps: [
            { id: 's1', type: 'wait', seconds: 60 },
            {
              id: 's2',
              type: 'condition',
              all: [{ path: 'traits.plan', op: 'exists' }],
              yes: [{ id: 's3', type: 'end' }],
            },
          ],
        },
      },
    })
    const { flow } = (await created.json()) as { flow: { id: string } }
    const published = await call('POST', `${flowsPath}/${flow.id}/publish`, {
      session,
      body: {},
    })
    if (published.status !== 200) {
      throw new Error(`publish answered ${published.status}`)
    }
  }
}

export async function newIngest(): Promise<Ingest> {
  const { session } = await login()
  const productId = await createProduct(session)
  const key = await createKeyOk(session, productId)
  if (previewOn(env, 'flows')) await publishFlows(session, productId)
  const queue = new RecordingQueue()
  return {
    session,
    productId,
    key: key.secret,
    queue,
    env: { ...env, EVENTS: queue as unknown as Queue },
  }
}

export function track(
  ingest: Pick<Ingest, 'key' | 'env'>,
  body: unknown,
): Promise<Response> {
  return call('POST', '/v1/track', {
    env: ingest.env,
    headers: { authorization: `Bearer ${ingest.key}` },
    body,
  })
}

export function identify(
  ingest: Pick<Ingest, 'key' | 'env'>,
  body: unknown,
): Promise<Response> {
  return call('POST', '/v1/identify', {
    env: ingest.env,
    headers: { authorization: `Bearer ${ingest.key}` },
    body,
  })
}

let messageCounter = 0

/**
 * Hands these message bodies to the Worker's own `queue` handler as one
 * `catalyst-events` batch, the way Cloudflare delivers them.
 */
export async function consume(
  bodies: unknown[],
  consumerEnv: Cloudflare.Env = env,
) {
  const batch = createMessageBatch(
    'catalyst-events',
    bodies.map((body) => ({
      id: `msg-${++messageCounter}`,
      timestamp: new Date(),
      body,
      attempts: 1,
    })),
  )
  const ctx = createExecutionContext()
  await worker.queue(batch, consumerEnv)
  const result = await getQueueResult(batch, ctx)
  return { ids: batch.messages.map((m) => m.id), result }
}

/** Everything `/v1/track` sent so far, through the consumer. */
export async function drain(ingest: Ingest) {
  return consume(ingest.queue.take())
}

export type EventRow = {
  product_id: string
  event_id: string
  name: string
  user_id: string
  occurred_at: number
  received_at: number
  properties: string
}

/** The product's rows in D1 `events`, read directly. */
export async function eventRows(productId: string): Promise<EventRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM events WHERE product_id = ? ORDER BY received_at, event_id',
  )
    .bind(productId)
    .all<EventRow>()
  return results
}

export async function readUser(
  ingest: Pick<Ingest, 'session' | 'productId'>,
  userId: string,
) {
  const response = await call(
    'GET',
    `/api/products/${ingest.productId}/users/${encodeURIComponent(userId)}`,
    { session: ingest.session },
  )
  if (response.status !== 200) {
    throw new Error(`user read answered ${response.status}`)
  }
  return (await response.json()) as {
    user_id: string
    profile: { traits: Record<string, unknown> } | null
    events: Array<{ event_id: string; occurred_at: string }>
  }
}
