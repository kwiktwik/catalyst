import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { park } from '../src/worker/pipeline/pause'
import { oldestOverdueSeconds } from '../src/worker/pipeline/tick'
import { pauseFlow } from '../src/worker/services/flows'
import { pauseRule } from '../src/worker/services/rule-writes'
import { productStatus } from '../src/worker/status'
import { call } from './api'
import { convert, ruleMessages } from './converted'
import {
  clearRuns,
  flowCall,
  flowMessages,
  flowOf,
  flowStatus,
  liveFlow,
  message,
  newFlowSetup,
  publishOk,
  pump,
  runRows,
  stepsPassed,
  textsSent,
  tickPump,
  turnOff,
  wait,
} from './flows'
import { connectMcp, createAgentKeyOk } from './mcp'
import {
  createRuleOk,
  deliveryRows,
  drainEvents,
  patchRule,
  rulesPath,
  type SendIngest,
  type Setup,
} from './rules'
import { emailsSent, identifyOk, newEmailSetup, v1 } from './unsubscribe'
import { day, hour, minute, onlyDelivery, setDelivery, trackOk } from './waits'

/** A paused rule or flow (docs/RULES.md, "Pause"). Time is only the `now` given to the queues, the cron and the pause. */

beforeEach(clearRuns)

afterEach(() => {
  vi.unstubAllGlobals()
})

/** At least a day from now: past every `received_at`. */
const start = (Math.floor(Date.now() / day) + 2) * day
const actor = { type: 'person', id: 'acc_1' } as const

const rule = (setup: SendIngest, id: string, pause: boolean, now: number) =>
  pauseRule(setup.env, setup.productId, actor, id, pause, now)

const flow = (setup: Setup, id: string, pause: boolean, now: number) =>
  pauseFlow(setup.env, setup.productId, actor, id, pause, now)

/** A rule, and one message for each of `users`, due at `start`. */
async function ruleDue(setup: Setup, users: string[]) {
  const made = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    wait_seconds: 60,
    message: { text: '{{ user.id }}' },
  })
  for (const user_id of users) {
    await trackOk(setup, { event: 'signed_up', user_id })
  }
  await drainEvents(setup)
  for (const { id } of await deliveryRows(setup.productId)) {
    await setDelivery(id, { due_at: start })
  }
  return made.id
}

const states = async (setup: SendIngest) =>
  Object.fromEntries(
    (await deliveryRows(setup.productId)).map((row) => [
      row.user_id,
      [row.status, row.reason, row.last_error].filter(Boolean).join(' '),
    ]),
  )

const read = async (setup: Setup) => {
  const response = await call(
    'GET',
    `/api/products/${setup.productId}/deliveries`,
    { session: setup.session },
  )
  return (
    (await response.json()) as {
      deliveries: Record<string, unknown>[]
    }
  ).deliveries[0]
}

it('holds a rule’s messages, and sends those at most 24 hours late', async () => {
  const setup = await newFlowSetup()
  const id = await ruleDue(setup, ['early', 'exact', 'later'])
  const rows = await deliveryRows(setup.productId)
  const dueOf = { early: -1, exact: 0, later: 3 * day }
  for (const row of rows) {
    const after = dueOf[row.user_id as keyof typeof dueOf]
    await setDelivery(row.id, { due_at: start + after })
  }
  await rule(setup, id, true, start - hour)
  await tickPump(setup, start)
  await tickPump(setup, start + 20 * hour)
  expect(textsSent(setup)).toEqual([])
  expect(await states(setup)).toEqual({
    early: 'scheduled',
    exact: 'scheduled',
    later: 'scheduled',
  })
  expect(await oldestOverdueSeconds(setup.env, start + 20 * hour)).toBe(0)

  await rule(setup, id, false, start + day)
  await tickPump(setup, start + day)
  expect(textsSent(setup)).toEqual(['exact'])
  expect(await states(setup)).toEqual({
    early: 'skipped held_too_long pause',
    exact: 'sent',
    later: 'scheduled',
  })
  // What the person chose is no problem to report.
  const { problems } = await productStatus(
    setup.env,
    setup.productId,
    start + day,
  )
  expect(JSON.stringify(problems)).not.toContain('late')
  await tickPump(setup, start + 3 * day)
  expect(textsSent(setup)).toEqual(['exact', 'later'])
})

it('uses no attempt, says what it waits for, and leaves the revision', async () => {
  const setup = await newFlowSetup()
  const id = await ruleDue(setup, ['u_1'])
  const path = rulesPath(setup.productId, id)
  const ask = async (what: string) => {
    const { session } = setup
    const response = await call('POST', `${path}/${what}`, { session })
    expect(response.status).toBe(200)
    return ((await response.json()) as { rule: Record<string, unknown> }).rule
  }
  const paused = await ask('pause')
  expect(paused).toMatchObject({ enabled: true, revision: 1 })
  expect(paused.paused_at).not.toBeNull()
  // A second click changes nothing.
  expect((await ask('pause')).paused_at).toBe(paused.paused_at)
  await tickPump(setup, start)
  expect(await read(setup)).toMatchObject({
    status: 'scheduled',
    due_at: null,
    waits_for: 'pause',
    attempts: 0,
  })
  expect(await ask('resume')).toMatchObject({ paused_at: null, revision: 1 })
  await ask('resume')
  const { results } = await env.DB.prepare(
    `SELECT action FROM changes WHERE target_id = ?1 AND action IN ('paused', 'resumed') ORDER BY rowid`,
  )
    .bind(id)
    .all()
  expect(results).toEqual([{ action: 'paused' }, { action: 'resumed' }])
})

it('turning a paused rule off ends what it held, and on again it sends', async () => {
  const setup = await newFlowSetup()
  const id = await ruleDue(setup, ['u_1'])
  await rule(setup, id, true, start)
  await tickPump(setup, start)
  await patchRule(setup, id, { enabled: false })
  expect(await states(setup)).toEqual({ u_1: 'skipped rule_off' })
  const off = await call('POST', `${rulesPath(setup.productId, id)}/pause`, {
    session: setup.session,
  })
  expect(off.status).toBe(409)
  const on = await patchRule(setup, id, { enabled: true })
  expect(await on.json()).toMatchObject({ rule: { paused_at: null } })
})

it('an unsubscribe during the pause stops the message', async () => {
  const setup = await newEmailSetup()
  const { id } = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { subject: 'Hi', html: '<p>Hi</p>' },
  })
  for (const user_id of ['stays', 'leaves']) {
    await identifyOk(setup, user_id, { email: `${user_id}@example.com` })
    await trackOk(setup, { event: 'signed_up', user_id })
  }
  const now = Date.now()
  await rule(setup, id, true, now)
  await pump({ ...setup } as unknown as Setup, now)
  expect(emailsSent(setup.provider)).toHaveLength(0)
  const stop = { user_id: 'leaves', medium: 'email' }
  expect((await v1(setup, 'unsubscribe', stop)).status).toBe(200)
  await rule(setup, id, false, now + hour)
  await tickPump(setup as unknown as Setup, now + hour)
  expect(await states(setup)).toEqual({
    stays: 'sent',
    leaves: 'skipped unsubscribed email',
  })
  expect(emailsSent(setup.provider)).toHaveLength(1)
})

it('people still enter a paused flow and go on, and an exit event still counts', async () => {
  const setup = await newFlowSetup()
  const { id } = await liveFlow(
    setup,
    flowOf([
      message('s1', setup.channelId),
      wait('s2', 3600),
      message('s3', setup.channelId),
    ]),
  )
  const now = Date.now()
  await flow(setup, id, true, now)
  for (const user_id of ['stays', 'buys']) {
    await trackOk(setup, { event: 'cart_abandoned', user_id })
  }
  await pump(setup, now)
  await tickPump(setup, now + hour + minute)
  // Both messages of both are held, and nothing is over.
  expect(await flowMessages(setup.productId)).toEqual([
    's1 scheduled',
    's1 scheduled',
    's3 scheduled',
    's3 scheduled',
  ])
  expect(await stepsPassed(setup.productId)).toContain('s3 done')
  await trackOk(setup, { event: 'order_paid', user_id: 'buys' })
  await tickPump(setup, now + 2 * hour)
  expect(textsSent(setup)).toEqual([])
  expect((await flowMessages(setup.productId)).join()).not.toContain('skipped')

  await flow(setup, id, false, now + 3 * hour)
  await tickPump(setup, now + 3 * hour)
  expect(textsSent(setup).sort()).toEqual(['s1', 's3'])
  expect(await flowMessages(setup.productId)).toEqual([
    's1 sent',
    's1 skipped exit_event_happened',
    's3 sent',
    's3 skipped exit_event_happened',
  ])
})

it('a flow’s message is not sent more than 24 hours late, nor outside its hours', async () => {
  const setup = await newFlowSetup()
  const { id } = await liveFlow(
    setup,
    flowOf([
      {
        ...message('s1', setup.channelId),
        send_hours: { from: '09:00', to: '21:00', time_zone: 'UTC' },
      },
    ]),
  )
  const enter = async (user_id: string, now: number) => {
    await trackOk(setup, { event: 'cart_abandoned', user_id })
    await pump(setup, now)
  }
  await enter('late', start + 10 * hour)
  await enter('night', start + 10 * hour)
  const rows = await deliveryRows(setup.productId)
  for (const { id: rowId } of rows) {
    await setDelivery(rowId, {
      status: 'scheduled',
      attempts: 0,
      sent_at: null,
    })
  }
  const dueAt = async (user_id: string, due_at: number) => {
    const row = rows.find((one) => one.user_id === user_id)
    await setDelivery(row?.id ?? '', { due_at })
  }
  setup.receiver.received.length = 0
  await flow(setup, id, true, start)
  await dueAt('late', start + 10 * hour)
  // Its hours open first: it is late from 9 o’clock on.
  await dueAt('night', start + 22 * hour)
  await tickPump(setup, start + 10 * hour)
  await tickPump(setup, start + 22 * hour)
  await tickPump(setup, start + day + 9 * hour)
  expect((await states(setup)).night).toBe('scheduled')

  const resumed = start + 2 * day + 8 * hour
  await flow(setup, id, false, resumed)
  await tickPump(setup, resumed)
  expect(textsSent(setup)).toEqual([])
  expect(await states(setup)).toEqual({
    late: 'skipped held_too_long pause',
    night: 'scheduled',
  })
  await tickPump(setup, resumed + hour)
  expect(textsSent(setup)).toEqual(['s1'])
})

it('a paused flow turned off sends nothing it held, or finishes after it goes on', async () => {
  const setup = await newFlowSetup()
  const now = Date.now()
  const held = async () => {
    const { id } = await liveFlow(
      setup,
      flowOf([message('s1', setup.channelId)]),
    )
    await flow(setup, id, true, now)
    await trackOk(setup, { event: 'cart_abandoned', user_id: `u_${id}` })
    await pump(setup, now)
    return id
  }
  const stopped = await held()
  expect((await turnOff(setup, stopped, 'stop')).status).toBe('off')
  expect(await flowMessages(setup.productId)).toEqual(['s1 skipped flow_off'])

  const finishing = await held()
  expect((await turnOff(setup, finishing, 'finish')).status).toBe('finishing')
  await tickPump(setup, now + hour)
  expect(await flowStatus(setup, finishing)).toBe('finishing')
  expect(textsSent(setup)).toEqual([])
  await flow(setup, finishing, false, now + hour)
  await tickPump(setup, now + hour)
  await tickPump(setup, now + 2 * hour)
  expect(textsSent(setup)).toEqual(['s1'])
  expect(await flowStatus(setup, finishing)).toBe('off')
  const response = await flowCall(setup, 'POST', `/${finishing}/pause`)
  expect(response.status).toBe(409)
})

it('a pause goes over from a rule to the flow it becomes, with what the rule held', async () => {
  const setup = await newFlowSetup()
  const id = await ruleDue(setup, ['u_1'])
  await rule(setup, id, true, start)
  await tickPump(setup, start)
  const made = await convert(setup, id)
  expect(await publishOk(setup, made.id)).toHaveProperty(
    'paused_at',
    new Date(start).toISOString(),
  )
  await tickPump(setup, start + hour)
  expect(await ruleMessages(setup, id)).toEqual(['scheduled'])
  await flow(setup, made.id, false, start + hour)
  await tickPump(setup, start + hour)
  expect(await ruleMessages(setup, id)).toEqual(['sent'])

  // Paused again as a flow: the old rule’s messages are held too.
  const [row] = await deliveryRows(setup.productId)
  await setDelivery(row?.id ?? '', { status: 'scheduled', due_at: start + day })
  await flow(setup, made.id, true, start + day)
  await tickPump(setup, start + day)
  expect(await ruleMessages(setup, id)).toEqual(['scheduled'])
  expect(setup.receiver.received).toHaveLength(1)
})

it('what waits for a pace is held from the pause on, and goes back in the line', async () => {
  const setup = await newFlowSetup()
  const paceIs = (n: number | null) =>
    env.DB.prepare('UPDATE channels SET pace_per_minute = ?2 WHERE id = ?1')
      .bind(setup.channelId, n)
      .run()
  await paceIs(1)
  const id = await ruleDue(setup, ['a', 'b', 'c'])
  await tickPump(setup, start)
  expect(textsSent(setup)).toHaveLength(1)
  // They were due 30 hours before the pause, and are not late because of it.
  await rule(setup, id, true, start + 30 * hour)
  await tickPump(setup, start + 31 * hour)
  expect(textsSent(setup)).toHaveLength(1)
  await rule(setup, id, false, start + 32 * hour)
  await tickPump(setup, start + 32 * hour)
  expect(textsSent(setup)).toHaveLength(2)
  await tickPump(setup, start + 32 * hour + minute)
  expect(textsSent(setup)).toHaveLength(3)
  await paceIs(null)
})

it('a message claimed during the pause is due again when the rule went on meanwhile', async () => {
  const setup = await newFlowSetup()
  await ruleDue(setup, ['u_1'])
  const { id } = await onlyDelivery(setup.productId)
  await setDelivery(id, { status: 'sending', attempts: 1 })
  await park(setup.env, { id, flow_run_id: null }, start)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'scheduled',
    attempts: 0,
    due_at: start,
  })
  await tickPump(setup, start)
  expect(textsSent(setup)).toEqual(['u_1'])
})

it('an agent pauses at once, and only a person’s yes lets it go on', async () => {
  const setup = await newFlowSetup()
  const id = await ruleDue(setup, ['u_1'])
  const made = await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  const { secret } = await createAgentKeyOk(setup, 'build')
  const mcp = await connectMcp(secret, setup.env)
  for (const [kind, input, path] of [
    ['rule', { rule_id: id }, `rules/${id}`],
    ['flow', { flow_id: made.id }, `flows/${made.id}`],
  ] as const) {
    const pausedAt = async () => {
      const response = await call(
        'GET',
        `/api/products/${setup.productId}/${path}`,
        { session: setup.session, env: setup.env },
      )
      const body = (await response.json()) as Record<
        string,
        { paused_at: string | null; revision: number }
      >
      return body[kind]
    }
    const paused = await mcp.tool(`pause_${kind}`, input)
    expect(paused.json).toMatchObject({ status: 'done' })
    const { revision } = (await pausedAt()) ?? {}
    const asked = await mcp.tool(`resume_${kind}`, { ...input, revision })
    expect(asked.json).toMatchObject({ status: 'needs_approval' })
    expect((await pausedAt())?.paused_at).not.toBeNull()
    const approval = `/api/products/${setup.productId}/approvals/${asked.json.approval_id}`
    const by = { session: setup.session, env: setup.env }
    const page = await call('GET', approval, by)
    expect(await page.json()).toMatchObject({
      approval: { button: 'Resume', status: 'pending' },
      [kind]: { [kind]: { name: expect.any(String) } },
      held: { messages: 0, late: 0 },
    })
    const yes = await call('POST', `${approval}/approve`, by)
    expect(yes.status, await yes.clone().text()).toBe(200)
    expect((await pausedAt())?.paused_at).toBeNull()
  }
  expect(await runRows(setup.productId)).toEqual([])
})
