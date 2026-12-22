import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { expect, it } from 'vitest'
import { call } from './api'
import worker from './worker-entry'

/**
 * KWIK-1734 T8 (R8): `/health` `prune_age_seconds`. Its own file, so its
 * storage has never seen a prune.
 */

async function pruneAge(): Promise<unknown> {
  const response = await call('GET', '/health')
  expect(response.status).toBe(200)
  const body = (await response.json()) as Record<string, unknown>
  expect(body).toHaveProperty('prune_age_seconds')
  return body.prune_age_seconds
}

async function fireCron(cron: string): Promise<void> {
  const ctx = createExecutionContext()
  await worker.scheduled(
    createScheduledController({ cron, scheduledTime: new Date() }),
    env,
  )
  await waitOnExecutionContext(ctx)
}

it('T8: prune_age_seconds is null before the first nightly cron and small after it', async () => {
  expect(await pruneAge()).toBeNull()

  // The every-minute cron is not the prune.
  await fireCron('* * * * *')
  expect(await pruneAge()).toBeNull()

  await fireCron('0 3 * * *')
  const age = await pruneAge()
  expect(age).toBeGreaterThanOrEqual(0)
  expect(age).toBeLessThan(10)
})
