import type { Bindings } from './env'
import { recordCronTick } from './pipeline/heartbeat'
import { tickMerges } from './pipeline/merge'
import { queueMessageEvents } from './pipeline/message-events'
import { pingMessage } from './pipeline/ping'
import { prune } from './pipeline/prune'
import { tick } from './pipeline/tick'

const nightlyCron = '0 3 * * *'

export async function handleScheduled(
  controller: ScheduledController,
  env: Bindings,
): Promise<void> {
  const now = Date.now()
  if (controller.cron === nightlyCron) {
    const removed = await prune(env, now)
    console.log(JSON.stringify({ event: 'cron_prune', ...removed }))
    return
  }

  await recordCronTick(env, now)
  const ping = pingMessage.parse({ type: 'ping' })
  await env.EVENTS.send(ping)
  await env.SENDS.send(ping)

  const result = await tick(env, now)
  if (Object.values(result).some((count) => count > 0)) {
    console.log(JSON.stringify({ event: 'cron_tick', ...result }))
  }
  const merges = await tickMerges(env, now)
  if (merges > 0) console.log(JSON.stringify({ event: 'cron_merges', merges }))
  await queueMessageEvents(env, now)
}
