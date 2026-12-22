import { getDb } from '../db/client'
import { meta } from '../db/schema'
import type { Bindings } from '../env'

/** Writes one meta row: `value`, or the time itself. `now` is UTC milliseconds from the caller. */
export async function writeMeta(
  env: Bindings,
  key: string,
  now: number,
  value = String(now),
): Promise<void> {
  await getDb(env)
    .insert(meta)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({
      target: meta.key,
      set: { value, updatedAt: now },
    })
}

export async function recordCronTick(
  env: Bindings,
  now: number,
): Promise<void> {
  await writeMeta(env, 'cron_last_tick_at', now)
}
