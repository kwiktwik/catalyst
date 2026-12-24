import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { oldestOverdueSeconds } from '../src/worker/pipeline/tick'
import { call } from './api'
import {
  flowMessages,
  flowOf,
  handle,
  hour,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  onlyRun,
  pump,
  runRows,
  textsSent,
  tickPump,
  wait,
  watchedDb,
} from './flows'
import { consume } from './ingest'
import { consumeSends, createRuleOk, type Setup } from './rules'
import { trackOk } from './waits'

/** KWIK-2175 9.9 and 9.12: flows switched off with people inside, a flow error next to a rule, and `/health`. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const enter = (setup: Setup, userId = 'u_1', extra: object = {}) =>
  trackOk(setup, { event: 'cart_abandoned', user_id: userId, ...extra })

function rule(setup: Setup, more: object = {}) {
  return createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: setup.channelId,
    message: { text: 'rule' },
    ...more,
  })
}

const off = (setup: Setup): Setup => ({
  ...setup,
  env: { ...setup.env, PREVIEW_FEATURES: '' },
})

async function health(consumerEnv: Cloudflare.Env) {
  const response = await call('GET', '/health', { env: consumerEnv })
  return (await response.json()) as {
    oldest_overdue_seconds: number
    oldest_overdue_run_seconds: number
  }
}

/** u_1 waits for a retry of `s1`, and u_2's `s1` is on the sends queue; both then wait an hour for `s3`. */
async function twoInside(setup: Setup) {
  await liveFlow(
    setup,
    flowOf([
      message('s1', setup.channelId),
      wait('s2', 3600),
      message('s3', setup.channelId),
    ]),
  )
  const t0 = Date.now()
  setup.receiver.reply(500)
  await enter(setup)
  await pump(setup, t0)
  await enter(setup, 'u_2')
  while (setup.queue.sent.length > 0) {
    for (const body of setup.queue.take()) await handle(setup.env, body, t0)
  }
  setup.receiver.reply(200)
  setup.receiver.received.length = 0
  return { t0, queued: setup.sends.take() }
}

it('9.9: switched off, rules send and flow messages are held; switched on, they go on', async () => {
  const setup = await newFlowSetup()
  const { t0, queued } = await twoInside(setup)
  await rule(setup)
  await rule(setup, { wait_seconds: 3600, message: { text: 'later' } })
  const paused = off(setup)

  // No statement touches a flow table, in the consumer, the cron or a send.
  const asked: string[] = []
  paused.env = watchedDb(paused.env, (run, sql) => {
    asked.push(sql)
    return run()
  })
  expect((await consumeSends(queued, paused.env)).retryMessages).toHaveLength(0)
  await enter(paused, 'u_3')
  await pump(paused, t0)
  const [run] = await runRows(setup.productId)
  await consume([{ type: 'run', id: run?.id }], paused.env)
  await tickPump(paused, t0 + 20 * minute)
  await tickPump(paused, t0 + 2 * hour)
  expect(
    asked.filter((sql) => /\bflow(s|_runs|_versions)\b/.test(sql)),
  ).toEqual([])

  expect(textsSent(setup)).toEqual(['rule', 'later'])
  expect(await flowMessages(setup.productId)).toEqual([
    's1 scheduled',
    's1 scheduled',
  ])
  expect((await runRows(setup.productId)).map((one) => one.status)).toEqual([
    'active',
    'active',
  ])
  expect(await oldestOverdueSeconds(paused.env, t0 + 2 * hour)).toBe(0)
  expect(await oldestOverdueSeconds(setup.env, t0 + 2 * hour)).toBeGreaterThan(
    3600,
  )

  // On again: each waiting message once, and nobody who came meanwhile.
  setup.receiver.received.length = 0
  await tickPump(setup, t0 + 3 * hour)
  expect(textsSent(setup).sort()).toEqual(['s1', 's1', 's3', 's3'])
  await tickPump(setup, t0 + 4 * hour)
  expect(setup.receiver.received).toHaveLength(4)
  expect(await runRows(setup.productId)).toHaveLength(2)
})

it('9.9: what is more than 24 hours late when flows are on again ends as held_too_long', async () => {
  const setup = await newFlowSetup()
  const { t0 } = await twoInside(setup)
  // `s1` was due after a minute at the latest, `s3` after an hour.
  await tickPump(off(setup), t0 + 12 * hour)
  await tickPump(setup, t0 + 24 * hour + 30 * minute)
  expect(await flowMessages(setup.productId)).toEqual([
    's1 skipped held_too_long',
    's1 skipped held_too_long',
    's3 sent',
    's3 sent',
  ])

  const other = await newFlowSetup()
  const later = await twoInside(other)
  await tickPump(other, later.t0 + 26 * hour)
  expect(
    (await runRows(other.productId)).map((one) => [
      one.status,
      one.exit_reason,
    ]),
  ).toEqual([
    ['ended', 'held_too_long'],
    ['ended', 'held_too_long'],
  ])
  expect(other.receiver.received).toHaveLength(0)
})

it('9.4, 9.9: an event that came while flows were off starts nothing when it is replayed', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  await enter(setup, 'u_1', { event_id: 'evt_off' })
  await pump(off(setup))
  await enter(setup, 'u_1', { event_id: 'evt_off' })
  await pump(setup)
  expect(await runRows(setup.productId)).toEqual([])
})

it('9.9: a flow query that throws neither stops nor repeats the rule, and the flow part is tried by itself', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  await rule(setup)
  await enter(setup)
  const broken = watchedDb(setup.env, async (run, sql) => {
    if (/\bflow(s|_runs|_versions)\b/.test(sql)) throw new Error('No flows.')
    return run()
  })
  const { result } = await consume(setup.queue.take(), broken)
  expect(result.retryMessages).toEqual([])
  const published = setup.sends.take()
  expect(published).toHaveLength(1)
  await consumeSends(published, broken)
  expect(textsSent(setup)).toEqual(['rule'])

  // Its own message fails and comes again by itself.
  const flowEvent = setup.queue.take()
  expect(flowEvent).toMatchObject([{ type: 'flow_event' }])
  const again = await consume(flowEvent, broken)
  expect(again.result.retryMessages).toHaveLength(1)
  expect((await consume(flowEvent, setup.env)).result.retryMessages).toEqual([])
  await pump(setup)
  expect(textsSent(setup)).toEqual(['rule', 's1'])

  // The cron too: the rule's waiting message goes out.
  await rule(setup, { wait_seconds: 60, message: { text: 'later' } })
  await enter(setup, 'u_2')
  await pump(setup)
  setup.receiver.received.length = 0
  const brokenTick = { ...setup, env: broken }
  expect(await tickPump(brokenTick, Date.now() + 2 * minute)).toMatchObject({
    published: 1,
    runs: 0,
  })
  expect(textsSent(setup)).toEqual(['later'])
})

it('9.12: /health says how late the oldest run is', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([wait('s1', 3600)]))
  await enter(setup)
  await pump(setup)
  expect((await health(setup.env)).oldest_overdue_run_seconds).toBe(0)
  const { id } = await onlyRun(setup.productId)
  await env.DB.prepare('UPDATE flow_runs SET due_at = ?2 WHERE id = ?1')
    .bind(id, Date.now() - 5 * minute)
    .run()
  const { oldest_overdue_run_seconds: late } = await health(setup.env)
  expect(late).toBeGreaterThanOrEqual(300)
  expect(late).toBeLessThanOrEqual(305)
  expect(
    (await health({ ...env, PREVIEW_FEATURES: '' })).oldest_overdue_run_seconds,
  ).toBe(0)
})
