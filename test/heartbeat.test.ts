import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { expect, it } from 'vitest'
import { z } from 'zod'
import worker from './worker-entry'

const healthBody = z.object({
  ok: z.boolean(),
  sha: z.string(),
  d1: z.boolean(),
  cron_age_seconds: z.number().nullable(),
  queue_events_age_seconds: z.number().nullable(),
  queue_sends_age_seconds: z.number().nullable(),
})

async function readHealth() {
  const ctx = createExecutionContext()
  const response = await worker.fetch(
    new Request('https://example.com/health'),
    env,
    ctx,
  )
  await waitOnExecutionContext(ctx)
  expect(response.status).toBe(200)
  return healthBody.parse(await response.json())
}

it('cron and both queue pings are null before the minute tick and fresh after it', async () => {
  const before = await readHealth()
  expect(before.ok).toBe(true)
  expect(before.d1).toBe(true)
  expect(before.cron_age_seconds).toBeNull()
  expect(before.queue_events_age_seconds).toBeNull()
  expect(before.queue_sends_age_seconds).toBeNull()

  const scheduledCtx = createExecutionContext()
  await worker.scheduled(
    createScheduledController({
      cron: '* * * * *',
      scheduledTime: new Date(),
    }),
    env,
  )
  await waitOnExecutionContext(scheduledCtx)

  for (const queueName of ['catalyst-events', 'catalyst-sends'] as const) {
    const batch = createMessageBatch(queueName, [
      {
        id: `${queueName}-ping`,
        timestamp: new Date(),
        body: { type: 'ping' },
        attempts: 1,
      },
    ])
    const queueCtx = createExecutionContext()
    await worker.queue(batch, env)
    const result = await getQueueResult(batch, queueCtx)
    expect(result.explicitAcks).toEqual([`${queueName}-ping`])
  }

  const after = await readHealth()
  expect(after.cron_age_seconds).toBeGreaterThanOrEqual(0)
  expect(after.cron_age_seconds).toBeLessThan(120)
  expect(after.queue_events_age_seconds).toBeGreaterThanOrEqual(0)
  expect(after.queue_events_age_seconds).toBeLessThan(120)
  expect(after.queue_sends_age_seconds).toBeGreaterThanOrEqual(0)
  expect(after.queue_sends_age_seconds).toBeLessThan(120)
})
