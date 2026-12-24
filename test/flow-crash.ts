import { expect } from 'vitest'
import { tick } from '../src/worker/pipeline'
import { fakeProvider } from './fixtures/fake-idempotent-channel'
import {
  clearRuns,
  flowMessages,
  flowOf,
  handle,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  onlyRun,
  stepsPassed,
  wait,
  watchedDb,
} from './flows'
import type { RecordingQueue } from './ingest'
import { createRuleOk, deliveryRows, type Setup } from './rules'
import { connectKind, trackOk } from './waits'

/**
 * KWIK-2175 9.2: one event on its way through a flow and a rule, and that way
 * with a crash at any call. The file that uses it registers `fake_idem`.
 */

/** Two messages, a wait, a condition and a third message, next to a rule on the same event. */
export async function newLive(): Promise<Setup> {
  const setup = await newFlowSetup()
  fakeProvider.reset()
  const channelId = await connectKind(setup, 'fake_idem', 'Idempotent')
  await liveFlow(
    setup,
    flowOf([
      message('s1', channelId),
      message('s2', channelId),
      wait('s3', 3600),
      {
        id: 's4',
        type: 'condition',
        all: [{ event: 'app_opened', op: 'not_happened' }],
        yes: [message('s5', channelId)],
        no: [],
      },
    ]),
  )
  await createRuleOk(setup, {
    event_name: 'cart_abandoned',
    channel_id: channelId,
    message: { text: 'rule' },
  })
  return setup
}

export const enter = (setup: Setup, userId = 'u_1') =>
  trackOk(setup, {
    event: 'cart_abandoned',
    user_id: userId,
    traits: { fake_id: 'f_1' },
  })

/** One run through every step once, each message once at the provider, and the rule's message once. */
export async function expectOnce(setup: Setup, label: string) {
  expect(await onlyRun(setup.productId), label).toMatchObject({
    status: 'finished',
  })
  expect(await stepsPassed(setup.productId), label).toEqual([
    's1 done',
    's2 done',
    's3 done',
    's4 yes',
    's5 done',
  ])
  expect(await flowMessages(setup.productId), label).toEqual([
    's1 sent',
    's2 sent',
    's5 sent',
  ])
  expect(await deliveryRows(setup.productId), label).toHaveLength(4)
  expect(
    [...fakeProvider.messages.values()].map((one) => one.message.text).sort(),
    label,
  ).toEqual(['rule', 's1', 's2', 's5'])
}

type Queued = { queue: RecordingQueue; body: unknown }

/**
 * The whole way of one event with one failure: the `failAt`-th D1 call or
 * queue write throws, before or after it took effect. A message whose handler
 * threw comes again, as Cloudflare redelivers it, and the cron goes on every
 * minute. Returns whether that call was reached.
 */
async function runWithCrash(
  setup: Setup,
  userId: string,
  failAt: number,
  when: 'before' | 'after',
): Promise<boolean> {
  let calls = 0
  // Each call has its own number, also of several at once.
  const around = async <T>(run: () => Promise<T>): Promise<T> => {
    const failing = ++calls === failAt
    if (failing && when === 'before') throw new Error('The Worker died here.')
    const result = await run()
    if (failing) throw new Error('The Worker died here.')
    return result
  }
  const dying = (queue: RecordingQueue) =>
    ({
      send: (body: unknown) => around(() => queue.send(body)),
      sendBatch: (messages: { body: unknown }[]) =>
        around(() => queue.sendBatch(messages)),
    }) as unknown as Queue
  const env = {
    ...watchedDb(setup.env, around),
    EVENTS: dying(setup.queue),
    SENDS: dying(setup.sends),
  }
  const drain = async (now: number) => {
    for (;;) {
      const next: Queued[] = [setup.queue, setup.sends].flatMap((queue) =>
        queue.take().map((body) => ({ queue, body })),
      )
      if (next.length === 0) return
      for (const { queue, body } of next) {
        await handle(env, body, now).catch(() => queue.send(body))
      }
    }
  }
  await enter(setup, userId)
  const t0 = Date.now()
  await drain(t0)
  // Far enough for every lease and retry, before the wait's end and after it.
  for (const at of [12, 24, 61, 73, 85, 97]) {
    await tick(env, t0 + at * minute).catch(() => undefined)
    await drain(t0 + at * minute)
  }
  return calls >= failAt
}

/** Crashes at the first call, the second and so on, until the way has no more. */
export async function crashEverywhere(when: 'before' | 'after') {
  const setup = await newLive()
  let failAt = 1
  for (; ; failAt++) {
    await clearRuns()
    fakeProvider.reset()
    const reached = await runWithCrash(setup, `u_${failAt}`, failAt, when)
    await expectOnce(setup, `${when} call ${failAt}`)
    if (!reached) break
  }
  // The whole way was covered: an event, two run messages, four sends and six ticks.
  expect(failAt).toBeGreaterThan(60)
}
