import { afterEach, expect, it, vi } from 'vitest'
import { registerChannel } from '../src/worker/channels'
import { tick } from '../src/worker/pipeline'
import { fakeIdempotentChannel } from './fixtures/fake-idempotent-channel'
import { enter, expectOnce, newLive } from './flow-crash'
import {
  handle,
  hour,
  minute,
  pump,
  runRows,
  tickPump,
  watchedDb,
} from './flows'
import { consume, track } from './ingest'
import { trackOk } from './waits'

/** KWIK-2175 9.2 and 9.11: what comes twice or at once changes nothing, and how many D1 calls it takes. */

registerChannel(fakeIdempotentChannel)

afterEach(() => {
  vi.unstubAllGlobals()
})

it('9.2: every message twice, two copies at once, and two cron ticks at once change nothing', async () => {
  const setup = await newLive()
  await enter(setup)
  const t0 = Date.now()
  const twice = async (now: number) => {
    for (;;) {
      const bodies = [...setup.queue.take(), ...setup.sends.take()]
      if (bodies.length === 0) return
      for (const body of bodies) {
        await Promise.all([1, 2].map(() => handle(setup.env, body, now)))
        await handle(setup.env, body, now)
      }
    }
  }
  await twice(t0)
  const due = t0 + hour + minute
  const ticks = await Promise.all([tick(setup.env, due), tick(setup.env, due)])
  expect(ticks.map((one) => one.runs).sort()).toEqual([0, 1])
  await twice(due)
  await expectOnce(setup, 'twice')
})

it('9.2: the same event sent twice makes one run, and a lost run message is sent again after its lease', async () => {
  const setup = await newLive()
  const body = {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: 'evt_twice',
    traits: { fake_id: 'f_1' },
  }
  await track(setup, body)
  await track(setup, body)
  const t0 = Date.now()
  await pump(setup, t0)
  expect(await runRows(setup.productId)).toHaveLength(1)

  const due = t0 + hour + minute
  await tick(setup.env, due)
  expect(setup.queue.take()).toHaveLength(1)
  expect((await tickPump(setup, due + 9 * minute)).runs).toBe(0)
  expect((await tickPump(setup, due + 11 * minute)).runs).toBe(1)
  await expectOnce(setup, 'lost')
})

it('9.11: at most 12 D1 calls per event message and 8 per run message; a batch of 50 stays under 600', async () => {
  const setup = await newLive()
  let calls = 0
  const env = watchedDb(setup.env, (run) => {
    calls++
    return run()
  })
  const counted = async (body: unknown, now: number) => {
    calls = 0
    await handle(env, body, now)
    return calls
  }
  await enter(setup)
  const [event] = setup.queue.take()
  const t0 = Date.now()
  expect(await counted(event, t0)).toBeLessThanOrEqual(12)
  const [run] = setup.queue.take()
  expect(run).toMatchObject({ type: 'run' })
  expect(await counted(run, t0)).toBeLessThanOrEqual(8)
  expect(await counted(run, t0)).toBeLessThanOrEqual(8)
  // Again, now that the event is decided, and the second half of the way.
  expect(await counted(event, t0)).toBeLessThanOrEqual(12)
  const due = t0 + 2 * hour
  await tick(setup.env, due)
  expect(await counted(setup.queue.take()[0], due)).toBeLessThanOrEqual(8)

  // Another run of the same event keeps writing in between: the flow part goes on in its own message.
  await enter(setup)
  const [contended] = setup.queue.take()
  calls = 0
  let writes = 0
  const racing = watchedDb(setup.env, async (run, sql) => {
    calls++
    if (sql.includes('UPDATE events')) {
      const other = [{ result: 'matched', rule_id: `rule_${writes++}` }]
      await setup.env.DB.prepare(
        'UPDATE events SET outcomes = ?1 WHERE product_id = ?2',
      )
        .bind(JSON.stringify(other), setup.productId)
        .run()
    }
    return run()
  })
  await handle(racing, contended, t0)
  expect(writes).toBeGreaterThan(2)
  expect(calls).toBeLessThanOrEqual(12)
  expect(setup.queue.take()).toMatchObject([{ type: 'flow_event' }])

  for (let i = 0; i < 50; i++) {
    await trackOk(setup, { event: 'cart_abandoned', user_id: `u_${i + 10}` })
  }
  calls = 0
  const { result } = await consume(setup.queue.take(), env)
  expect(result.retryMessages).toEqual([])
  expect(calls).toBeGreaterThan(50)
  expect(calls).toBeLessThanOrEqual(600)
})
