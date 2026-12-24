import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import { call } from './api'
import type { Ingest } from './ingest'

/** Helpers for the tests of Home: its status, its sample event, and rows put straight into D1. */

export type Step = {
  id: string
  title: string
  done: boolean
  detail: string
  next: {
    text: string
    action: { label: string; path: string } | null
    rule: { id: string; name: string } | null
  } | null
}

export type Problem = {
  code: string
  id: string
  text: string
  action: { label: string; path: string }
}

export type Status = {
  product: { name: string }
  sending: boolean
  steps: Step[]
  can_send_sample: boolean
  problems: Problem[]
  totals: { sent: number; delivered: number; skipped: number; failed: number }
  latest_messages: { id: string; status: string }[]
}

type Owner = Pick<Ingest, 'session' | 'productId'>

export async function statusOf(owner: Owner): Promise<Status> {
  const response = await call(
    'GET',
    `/api/products/${owner.productId}/status`,
    {
      session: owner.session,
    },
  )
  expect(response.status).toBe(200)
  return (await response.json()) as Status
}

/** The ids of the steps that are done. */
export async function doneSteps(owner: Owner): Promise<string[]> {
  const { steps } = await statusOf(owner)
  return steps.filter((step) => step.done).map((step) => step.id)
}

/** "Send a sample event", as Home sends it. The queues in `env` record what it would publish. */
export function sendSample(owner: Owner & Partial<Pick<Ingest, 'env'>>) {
  return call('POST', `/api/products/${owner.productId}/sample-event`, {
    session: owner.session,
    env: owner.env,
  })
}

/** `count` finished messages of a rule, `minutesAgo` old, as the pipeline leaves them. */
export async function addMessages(
  owner: Owner,
  message: {
    ruleId: string
    channelId: string
    status: 'sent' | 'skipped' | 'failed'
    reason?: string
    detail?: string
    minutesAgo?: number
    /** When the event came in, for a rule that waits. */
    madeMinutesAgo?: number
  },
  count: number,
) {
  const ended = Date.now() - (message.minutesAgo ?? 10) * 60_000
  const made = message.madeMinutesAgo
    ? Date.now() - message.madeMinutesAgo * 60_000
    : ended
  const insert = env.DB.prepare(
    `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id,
       status, reason, last_error, attempts, sent_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'u_1', ?5, ?6, ?7, ?8, 1, ?9, ?10, ?11)`,
  )
  await env.DB.batch(
    Array.from({ length: count }, () => {
      const id = crypto.randomUUID()
      return insert.bind(
        `dlv_${id}`,
        owner.productId,
        message.ruleId,
        `evt_${id}`,
        message.channelId,
        message.status,
        message.reason ?? null,
        message.detail ?? null,
        message.status === 'sent' ? ended : null,
        made,
        ended,
      )
    }),
  )
}
