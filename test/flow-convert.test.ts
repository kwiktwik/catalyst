import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { call } from './api'
import {
  convert,
  event,
  happen,
  newConverted,
  newRule,
  readReplacing,
  ruleInD1,
  ruleMessages,
  sharedRow,
  undecide,
} from './converted'
import {
  flowCall,
  flowMessages,
  flowStatus,
  flowsOn,
  handle,
  hour,
  minute,
  publishOk,
  pump,
  runRows,
  textsSent,
  tickPump,
  turnOff,
  watchedDb,
} from './flows'
import { deleteRule, deliveryRows, patchRule, rulesPath } from './rules'
import { trackOk } from './waits'

/** KWIK-2178 12.3: a rule becomes a flow, and no event ever sends twice. */

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the draft', () => {
  it('does what the rule does, once per rule, and leaves the rule as it is', async () => {
    const { setup, rule } = await newRule({
      conditions: [{ path: 'properties.value', op: 'gt', value: 10 }],
      wait_seconds: 3600,
      unless_event: 'order_paid',
    })
    const flow = await convert(setup, rule.id)
    expect(flow).toMatchObject({
      name: rule.name,
      status: 'draft',
      draft: {
        trigger: {
          event,
          conditions: [{ path: 'properties.value', op: 'gt', value: 10 }],
        },
        entry: 'every_time',
        exit_events: ['order_paid'],
        steps: [
          { type: 'wait', seconds: 3600 },
          {
            type: 'message',
            channel_id: setup.channelId,
            message: { text: 'Come back' },
          },
        ],
      },
      replaces: { id: rule.id, retired: false, messages_waiting: 0 },
    })
    expect((await convert(setup, rule.id, 200)).id).toBe(flow.id)
    expect(await ruleInD1(rule.id)).toMatchObject({
      enabled: 1,
      retired_at: null,
    })
    // Deleted again, the rule is as before and can be converted anew.
    await flowCall(setup, 'DELETE', `/${flow.id}`)
    expect(await ruleInD1(rule.id)).toEqual({
      enabled: 1,
      retired_at: null,
      deleted_at: null,
    })
    expect((await convert(setup, rule.id)).id).not.toBe(flow.id)
  })

  it('two clicks at once make one', async () => {
    const { setup, rule } = await newRule()
    const both = await Promise.all(
      [1, 2].map(async () => {
        const response = await call(
          'POST',
          `${rulesPath(setup.productId, rule.id)}/convert`,
          { session: setup.session, env: flowsOn },
        )
        return ((await response.json()) as { flow: { id: string } }).flow.id
      }),
    )
    expect(both[0]).toBeTruthy()
    expect(both[0]).toBe(both[1])
  })

  it('is refused for a rule whose conditions cannot be read: it starts nothing', async () => {
    const { setup, rule } = await newRule()
    await env.DB.prepare("UPDATE rules SET conditions = '[1]' WHERE id = ?1")
      .bind(rule.id)
      .run()
    const response = await call(
      'POST',
      `${rulesPath(setup.productId, rule.id)}/convert`,
      { session: setup.session, env: flowsOn },
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: { code: 'rule_unreadable' },
    })
  })
})

describe('published', () => {
  it('the rule is retired: in no list, and not to be changed', async () => {
    const { setup, rule, flow } = await newConverted()
    expect(await ruleInD1(rule.id)).toEqual({
      enabled: 1,
      retired_at: expect.any(Number),
      deleted_at: null,
    })
    const list = await call('GET', rulesPath(setup.productId), {
      session: setup.session,
    })
    expect(await list.json()).toEqual({ rules: [] })
    for (const response of [
      await patchRule(setup, rule.id, { enabled: false }),
      await deleteRule(setup, rule.id),
    ]) {
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({
        error: { code: 'rule_converted', flow_id: flow.id },
      })
    }
    const read = await call('GET', rulesPath(setup.productId, rule.id), {
      session: setup.session,
    })
    expect(await read.json()).toMatchObject({
      rule: { id: rule.id },
      flow: { id: flow.id, took_over: true },
    })
  })

  it('what the rule had waiting still goes out, once, and new events go to the flow', async () => {
    const { setup, rule } = await newRule({ wait_seconds: 3600 })
    await happen(setup, 'u_1')
    const flow = await convert(setup, rule.id)
    await publishOk(setup, flow.id)
    expect((await readReplacing(setup, flow.id)).replaces).toMatchObject({
      retired: true,
      messages_waiting: 1,
    })
    await happen(setup, 'u_2')
    expect(await runRows(setup.productId)).toMatchObject([{ user_id: 'u_2' }])
    const due = Date.now() + hour + minute
    await tickPump(setup, due)
    await tickPump(setup, due + hour)
    expect(textsSent(setup)).toEqual(['Come back', 'Come back'])
    expect(await ruleMessages(setup, rule.id)).toEqual(['sent'])
    expect(await flowMessages(setup.productId)).toContain('message sent')
  })

  it('two events of one person both send, as with the rule', async () => {
    const { setup } = await newConverted({ wait_seconds: 3600 })
    await happen(setup, 'u_1')
    await happen(setup, 'u_1')
    await tickPump(setup, Date.now() + hour + minute)
    expect(textsSent(setup)).toEqual(['Come back', 'Come back'])
  })

  it('a rule that was off: what it had waiting stays unsent', async () => {
    const { setup, rule } = await newRule({ wait_seconds: 3600 })
    await happen(setup, 'u_1')
    await patchRule(setup, rule.id, { enabled: false })
    await publishOk(setup, (await convert(setup, rule.id)).id)
    await tickPump(setup, Date.now() + hour + minute)
    expect(textsSent(setup)).toEqual([])
    expect(await ruleMessages(setup, rule.id)).toEqual(['skipped rule_off'])
  })
})

describe('one event across the switch sends once', () => {
  it('used by the rule before, it does not start the flow', async () => {
    const { setup, rule } = await newRule()
    const { eventId, body } = await happen(setup, 'u_1')
    await publishOk(setup, (await convert(setup, rule.id)).id)
    await handle(setup.env, body, Date.now())
    await pump(setup)
    // Also when the first Worker died before it came to the flows.
    await undecide(eventId)
    await handle(setup.env, body, Date.now())
    await pump(setup)
    expect(await runRows(setup.productId)).toEqual([])
    expect(textsSent(setup)).toEqual(['Come back'])
  })

  it('used by the flow, matching that ignores retired_at sends nothing', async () => {
    const { setup, rule, flow } = await newConverted()
    const { eventId, body } = await happen(setup, 'u_1')
    expect(await sharedRow(setup, rule.id, eventId)).toMatchObject({
      status: 'skipped',
      reason: 'converted_to_flow',
      rule_id: rule.id,
      user_id: 'u_1',
    })
    // To a Worker from before the column the rule is simply on.
    await env.DB.prepare('UPDATE rules SET retired_at = NULL WHERE id = ?1')
      .bind(rule.id)
      .run()
    await handle(setup.env, body, Date.now())
    await pump(setup)
    expect(textsSent(setup)).toEqual(['Come back'])
    // The event it has not seen goes to the rule, and then not to the flow.
    const fresh = await happen(setup, 'u_1')
    expect(textsSent(setup)).toHaveLength(2)
    expect(await sharedRow(setup, rule.id, fresh.eventId)).toMatchObject({
      status: 'sent',
    })
    expect(await runRows(setup.productId)).toMatchObject([
      { flow_id: flow.id, event_id: eventId },
    ])
  })

  it('a Worker from before this change finds no version of the flow to start as well', async () => {
    const { setup, flow } = await newConverted()
    // Its query, word for word (`flow-events.ts` at e5ee341).
    const old = await env.DB.prepare(
      `SELECT f.id FROM flows f JOIN flow_versions v ON v.id = f.live_version_id
       WHERE f.product_id = ?1 AND f.status = 'on' AND f.deleted_at IS NULL`,
    )
      .bind(setup.productId)
      .all()
    expect(old.results).toEqual([])
    expect(await readReplacing(setup, flow.id)).toMatchObject({
      status: 'on',
      live_version: 1,
    })
  })

  it.each(['rule', 'flow'] as const)(
    'two copies at once, one from each side: the %s is first',
    async (first) => {
      const { setup, rule } = await newRule()
      await trackOk(setup, { event, user_id: 'u_1' })
      const [body] = setup.queue.take()
      const flow = await convert(setup, rule.id)
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let arrived = () => {}
      const reading = new Promise<void>((resolve) => {
        arrived = resolve
      })
      // This copy has read the rule as live, and stores its message later.
      const slow = watchedDb(setup.env, async (run, sql) => {
        const result = await run()
        if (sql.includes('FROM rules')) {
          arrived()
          await held
        }
        return result
      })
      const old = handle(slow, body, Date.now())
      await reading
      await publishOk(setup, flow.id)
      if (first === 'rule') {
        release()
        await old
        await handle(setup.env, body, Date.now())
      } else {
        await handle(setup.env, body, Date.now())
        release()
        await old
      }
      await pump(setup)
      expect(textsSent(setup)).toEqual(['Come back'])
      expect(await runRows(setup.productId)).toHaveLength(
        first === 'rule' ? 0 : 1,
      )
    },
  )

  it('both copies at once after the switch make one run and one message', async () => {
    const { setup } = await newConverted()
    await trackOk(setup, { event, user_id: 'u_1' })
    const [body] = setup.queue.take()
    await Promise.all([1, 2].map(() => handle(setup.env, body, Date.now())))
    await pump(setup)
    expect(await runRows(setup.productId)).toHaveLength(1)
    expect(textsSent(setup)).toEqual(['Come back'])
  })
})

describe('turned off with a message of the rule still waiting', () => {
  async function waiting() {
    const { setup, rule } = await newRule({ wait_seconds: 3600 })
    await happen(setup, 'u_1')
    const flow = await convert(setup, rule.id)
    await publishOk(setup, flow.id)
    return { setup, rule, flow }
  }
  const later = () => Date.now() + hour + minute

  it('stop: it is not sent, and an old Worker cannot start the rule again', async () => {
    const { setup, rule, flow } = await waiting()
    expect((await turnOff(setup, flow.id, 'stop')).status).toBe('off')
    expect(await ruleInD1(rule.id)).toMatchObject({ enabled: 0 })
    expect(await ruleMessages(setup, rule.id)).toEqual(['skipped flow_off'])
    // On again: the rule may send again, but what was stopped stays so.
    await publishOk(setup, flow.id)
    expect(await ruleInD1(rule.id)).toMatchObject({ enabled: 1 })
    await tickPump(setup, later())
    expect(textsSent(setup)).toEqual([])
  })

  it('finish: the flow is finishing until it is sent, and only then is the rule off', async () => {
    const { setup, rule, flow } = await waiting()
    expect((await turnOff(setup, flow.id, 'finish')).status).toBe('finishing')
    await tickPump(setup, Date.now())
    expect(await flowStatus(setup, flow.id)).toBe('finishing')
    expect(await ruleInD1(rule.id)).toMatchObject({ enabled: 1 })
    await tickPump(setup, later())
    expect(textsSent(setup)).toEqual(['Come back'])
    await tickPump(setup, later() + minute)
    expect(await flowStatus(setup, flow.id)).toBe('off')
    expect(await ruleInD1(rule.id)).toMatchObject({ enabled: 0 })
  })

  it('deleted: it is not sent, and the rule is gone with the flow', async () => {
    const { setup, rule, flow } = await waiting()
    await happen(setup, 'u_2')
    // A delete that is refused stops nothing, and nobody.
    await turnOff(setup, flow.id, 'finish')
    const refused = await flowCall(setup, 'DELETE', `/${flow.id}?revision=1`)
    expect(refused.status).toBe(409)
    expect(await ruleMessages(setup, rule.id)).toEqual(['scheduled'])
    expect(await runRows(setup.productId)).toMatchObject([{ status: 'active' }])

    expect((await flowCall(setup, 'DELETE', `/${flow.id}`)).status).toBe(200)
    expect(await runRows(setup.productId)).toMatchObject([
      { status: 'ended', exit_reason: 'flow_off' },
    ])
    expect(await ruleInD1(rule.id)).toMatchObject({
      enabled: 0,
      deleted_at: expect.any(Number),
    })
    await tickPump(setup, later())
    expect(textsSent(setup)).toEqual([])
    expect(await ruleMessages(setup, rule.id)).toEqual(['skipped flow_off'])
  })
})

it('the row that keeps the event from the rule is shown nowhere', async () => {
  const { setup } = await newConverted()
  await happen(setup, 'u_1')
  expect(await deliveryRows(setup.productId)).toHaveLength(2)
  const base = `/api/products/${setup.productId}`
  const get = async (path: string) => {
    const response = await call('GET', `${base}${path}`, {
      session: setup.session,
      env: flowsOn,
    })
    expect(response.status).toBe(200)
    return response.text()
  }
  const list = JSON.parse(await get('/deliveries')) as { deliveries: unknown[] }
  expect(list.deliveries).toHaveLength(1)
  for (const path of [
    '/deliveries',
    '/users/u_1/timeline',
    '/events',
    '/status',
  ]) {
    expect(await get(path)).not.toContain('converted_to_flow')
  }
})

it('every write around a converted rule leaves exactly one row in the log', async () => {
  const { setup, rule } = await newRule({ wait_seconds: 3600 })
  await happen(setup, 'u_1')
  const actions = async () => {
    const { results } = await env.DB.prepare(
      "SELECT action || ' ' || target_type AS did FROM changes WHERE product_id = ?1 ORDER BY rowid",
    )
      .bind(setup.productId)
      .all<{ did: string }>()
    return results.map((row) => row.did)
  }
  const before = (await actions()).length
  const flow = await convert(setup, rule.id)
  await convert(setup, rule.id, 200)
  await publishOk(setup, flow.id)
  await publishOk(setup, flow.id)
  await turnOff(setup, flow.id, 'finish')
  await tickPump(setup, Date.now() + hour + minute)
  await tickPump(setup, Date.now() + 2 * hour)
  await publishOk(setup, flow.id)
  await flowCall(setup, 'DELETE', `/${flow.id}`)
  expect((await actions()).slice(before)).toEqual([
    'created flow',
    'turned_on flow',
    'turned_off flow',
    'turned_on flow',
    'deleted flow',
  ])
})
