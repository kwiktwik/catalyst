import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { call, createProduct, login } from './api'
import {
  convert,
  happen,
  newRule,
  readReplacing,
  ruleMessages,
} from './converted'
import {
  createFlowOk,
  end,
  type FlowJson,
  flowCall,
  flowMessages,
  flowOf,
  flowsOn,
  handle,
  hour,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  type Owner,
  publishOk,
  pump,
  runRows,
  textsSent,
  tickPump,
  turnOff,
  wait,
  watchedDb,
} from './flows'
import { trackOk } from './waits'

/** KWIK-2178 12.1, 12.2, 12.4 and 12.5: who is where in a flow, taking them out, and copying a flow. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const day = 24 * hour

async function answer<T>(response: Response, status = 200): Promise<T> {
  const text = await response.text()
  expect([response.status, text]).toEqual([status, expect.any(String)])
  return JSON.parse(text) as T
}

type People = {
  version: { number: number } | null
  entered: number
  steps: { step_id: string; waiting: number; passed: number }[]
  earlier: { step_id: string; wait_seconds: number; waiting: number }[]
}

async function peopleOf(owner: Owner, flowId: string): Promise<People> {
  return answer(await flowCall(owner, 'GET', `/${flowId}/people`))
}

type AtStep = {
  people: { user_id: string; wait_ends_at: string; version: number }[]
  next_after: string | null
}

async function atStep(owner: Owner, flowId: string, step: string, after = '') {
  const query = after === '' ? '' : `?after=${encodeURIComponent(after)}`
  return answer<AtStep>(
    await flowCall(owner, 'GET', `/${flowId}/people/${step}${query}`),
  )
}

/** One request below a person's page. */
function userCall(owner: Owner, method: string, path: string) {
  return call(method, `/api/products/${owner.productId}/users/${path}`, {
    session: owner.session,
    env: flowsOn,
  })
}

/** Saves another draft and publishes it with `people`. */
async function publishOver(
  owner: Owner,
  flowId: string,
  draft: unknown,
  people: 'stop' | 'finish',
) {
  await answer(await flowCall(owner, 'PATCH', `/${flowId}`, { draft }))
  const body = { people }
  const { flow } = await answer<{ flow: FlowJson }>(
    await flowCall(owner, 'POST', `/${flowId}/publish`, body),
  )
  return flow
}

it('12.1: counts who waits at each step and who passed it in 30 days, on every version', async () => {
  const setup = await newFlowSetup()
  const { channelId } = setup
  const draft = flowOf([
    wait('w1', 3600),
    message('m1', channelId),
    wait('w2', 86_400),
    end('e1'),
  ])
  const flow = await liveFlow(setup, draft)
  for (const user of ['u_1', 'u_2', 'u_3']) await happen(setup, user)
  const [first] = await runRows(setup.productId)
  // One goes on to the second wait.
  await env.DB.prepare('UPDATE flow_runs SET due_at = ?2 WHERE id = ?1')
    .bind(first?.id, Date.now() - minute)
    .run()
  await tickPump(setup, Date.now())

  expect(await peopleOf(setup, flow.id)).toMatchObject({
    version: { number: 1, definition: { entry: 'once_at_a_time' } },
    days: 30,
    entered: 3,
    steps: [
      { step_id: 'w1', waiting: 2, passed: 1 },
      { step_id: 'm1', waiting: 0, passed: 1 },
      { step_id: 'w2', waiting: 1, passed: 0 },
      { step_id: 'e1', waiting: 0, passed: 0 },
    ],
    earlier: [],
  })

  // A version without the first wait: those in it are still there.
  const next = flowOf([message('m1', channelId), wait('w2', 86_400), end('e1')])
  await publishOver(setup, flow.id, next, 'finish')
  expect(await peopleOf(setup, flow.id)).toMatchObject({
    version: { number: 2 },
    steps: [
      { step_id: 'm1', passed: 1 },
      { step_id: 'w2', waiting: 1 },
      { step_id: 'e1' },
    ],
    earlier: [{ step_id: 'w1', wait_seconds: 3600, waiting: 2 }],
  })
  expect((await atStep(setup, flow.id, 'w1')).people).toMatchObject([
    { version: 1 },
    { version: 1 },
  ])

  // What was passed more than 30 days ago does not count.
  await env.DB.prepare(
    'UPDATE flow_run_steps SET created_at = created_at - ?1 WHERE product_id = ?2',
  )
    .bind(31 * day, setup.productId)
    .run()
  const old = await peopleOf(setup, flow.id)
  expect(old.steps.map((step) => step.passed)).toEqual([0, 0, 0])

  const draftOnly = await createFlowOk(setup, draft, 'Never published')
  expect(await peopleOf(setup, draftOnly.id)).toMatchObject({
    version: null,
    steps: [],
  })
})

it('12.1: the people at a step, 50 a page, the one whose wait ends first on top', async () => {
  const setup = await newFlowSetup()
  const flow = await liveFlow(setup, flowOf([wait('w1', 3600)]))
  await happen(setup, 'u_first')
  const [run] = await runRows(setup.productId)
  const due = Date.now() + hour
  // Several end at the same moment, across the end of a page.
  await env.DB.prepare(
    `INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry,
       step_id, due_at, status, created_at, updated_at)
     SELECT 'run_' || ?1 || i.value, r.product_id, r.flow_id, r.version_id, r.event_id,
       'u_' || i.value, r.entry, r.step_id, ?2 + (i.value / 10) * 1000, 'active', r.created_at, r.updated_at
     FROM flow_runs r, (
       WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 119)
       SELECT value FROM n
     ) i WHERE r.id = ?1`,
  )
    .bind(run?.id, due + hour)
    .run()

  const seen: AtStep['people'] = []
  const sizes: number[] = []
  let after: string | null = ''
  while (after !== null) {
    const page: AtStep = await atStep(setup, flow.id, 'w1', after)
    seen.push(...page.people)
    sizes.push(page.people.length)
    after = page.next_after
  }
  expect(sizes).toEqual([50, 50, 20])
  expect(new Set(seen.map((person) => person.user_id)).size).toBe(120)
  expect(seen[0]?.user_id).toBe('u_first')
  const ends = seen.map((person) => person.wait_ends_at)
  expect(ends).toEqual([...ends].sort())

  const wrong = await flowCall(setup, 'GET', `/${flow.id}/people/w1?after=x`)
  expect(await answer(wrong, 400)).toMatchObject({
    error: { code: 'invalid_after' },
  })
})

it('12.2: a person’s flows with the step, and "Remove from flow" ends it, logs it and sends nothing', async () => {
  const setup = await newFlowSetup()
  const steps = [wait('w1', 3600), message('m1', setup.channelId)]
  const flow = await liveFlow(setup, flowOf(steps, { entry: 'every_time' }))
  const other = await liveFlow(setup, flowOf([wait('x1', 7200)]), 'Other')
  await happen(setup, 'u_1')
  await happen(setup, 'u_1')
  await happen(setup, 'u_2')

  const read = async () =>
    answer<{ flows: { id: string }[] }>(
      await userCall(setup, 'GET', 'u_1/flows'),
    )
  const { flows } = await read()
  expect(flows).toHaveLength(2)
  expect(flows.find((one) => one.id === flow.id)).toEqual({
    id: flow.id,
    name: flow.name,
    at: [
      {
        step_id: 'w1',
        wait_seconds: 3600,
        times: 2,
        key: null,
        entered_at: expect.any(String),
        wait_ends_at: expect.any(String),
      },
    ],
  })

  const remove = async () =>
    answer(await userCall(setup, 'DELETE', `u_1/flows/${flow.id}`))
  expect(await remove()).toEqual({ removed: true })
  expect(await remove()).toEqual({ removed: false })
  expect((await read()).flows.map((one) => one.id)).toEqual([other.id])

  const log = await answer<{ changes: { action: string }[] }>(
    await call('GET', `/api/products/${setup.productId}/changes`, {
      session: setup.session,
    }),
  )
  expect(log.changes.filter((one) => one.action === 'removed')).toMatchObject([
    { target: 'user', user_id: 'u_1', details: { name: flow.name } },
  ])

  await tickPump(setup, Date.now() + hour + minute)
  // The other person's message only.
  expect(await flowMessages(setup.productId)).toEqual(['m1 sent'])
  // A person who was taken out comes in again with the next event.
  await happen(setup, 'u_1')
  expect((await read()).flows).toHaveLength(2)

  const missing = await userCall(setup, 'DELETE', 'u_1/flows/flow_none')
  expect(missing.status).toBe(404)
})

it('12.4: "Stop everyone on the old version" stops them and no one else', async () => {
  const setup = await newFlowSetup()
  const draft = (text: string) =>
    flowOf([wait('w1', 3600), message('m1', setup.channelId, text)])
  const flow = await liveFlow(setup, draft('one'))
  await happen(setup, 'u_1')

  // Left alone they finish on their own version.
  const second = await publishOver(setup, flow.id, draft('two'), 'finish')
  expect(second.people_inside).toBe(1)
  await happen(setup, 'u_2')
  const third = await publishOver(setup, flow.id, draft('three'), 'stop')
  expect(third).toMatchObject({ status: 'on', people_inside: 0 })
  expect(await runRows(setup.productId)).toMatchObject([
    { status: 'ended', exit_reason: 'version_stopped' },
    { status: 'ended', exit_reason: 'version_stopped' },
  ])
  await happen(setup, 'u_3')
  await tickPump(setup, Date.now() + hour + minute)
  expect(textsSent(setup)).toEqual(['three'])
})

it('12.4: an event that was read before "Stop everyone" starts the new version, not the old one', async () => {
  const setup = await newFlowSetup()
  const draft = (text: string) =>
    flowOf([wait('w1', 3600), message('m1', setup.channelId, text)])
  const flow = await liveFlow(setup, draft('one'))
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  const [body] = setup.queue.take()
  // Between the two batches of `decideFlows`: the old version is read, no run is stored.
  let published = 0
  const slow = watchedDb(setup.env, async (run, sql) => {
    const result = await run()
    if (sql.includes('v.id AS version_id') && published++ === 0) {
      await publishOver(setup, flow.id, draft('two'), 'stop')
    }
    return result
  })
  await handle(slow, body, Date.now())
  expect(published).toBe(1)
  expect(await runRows(setup.productId)).toEqual([])
  // The event goes on as a message of its own, and reads the version of now.
  await pump(setup)
  const { results } = await env.DB.prepare(
    `SELECT v.number, r.status FROM flow_runs r JOIN flow_versions v ON v.id = r.version_id
     WHERE r.product_id = ?1`,
  )
    .bind(setup.productId)
    .all()
  expect(results).toEqual([{ number: 2, status: 'active' }])
  await tickPump(setup, Date.now() + hour + minute)
  expect(textsSent(setup)).toEqual(['two'])
})

it('12.4: of a converted flow, the rule’s own messages are an old version from its second publish on', async () => {
  const { setup, rule } = await newRule({ wait_seconds: 3600 })
  await happen(setup, 'u_1')
  const flow = await convert(setup, rule.id)
  // The first publish takes over; there is no old version of the flow to stop.
  await answer(
    await flowCall(setup, 'POST', `/${flow.id}/publish`, { people: 'stop' }),
  )
  expect(await ruleMessages(setup, rule.id)).toEqual(['scheduled'])
  expect((await readReplacing(setup, flow.id)).replaces).toMatchObject({
    messages_waiting: 1,
  })

  const next = flowOf([message('m1', setup.channelId)])
  await publishOver(setup, flow.id, next, 'stop')
  expect(await ruleMessages(setup, rule.id)).toEqual([
    'skipped version_stopped',
  ])
  await tickPump(setup, Date.now() + hour + minute)
  expect(textsSent(setup)).toEqual([])
})

it('12.5: a copy in another product of the account has its channels to choose again', async () => {
  const { setup, rule } = await newRule({ wait_seconds: 60 })
  const flow = await convert(setup, rule.id)
  await publishOk(setup, flow.id)
  const target = await createProduct(setup.session, 'Second shop')
  const copy = async (productId: string, status: number) =>
    answer<{ flow: FlowJson; product: object }>(
      await flowCall(setup, 'POST', `/${flow.id}/copy`, {
        product_id: productId,
      }),
      status,
    )
  const { flow: made, product } = await copy(target, 201)
  expect(product).toEqual({ id: target, name: 'Second shop' })
  expect(made).toMatchObject({
    name: flow.name,
    status: 'draft',
    replaces: null,
    draft: {
      steps: [
        { type: 'wait', seconds: 60 },
        {
          type: 'message',
          channel_id: null,
          message: { text: 'Come back' },
        },
      ],
    },
  })
  const there = await flowCall(
    { session: setup.session, productId: target },
    'GET',
    `/${made.id}`,
  )
  expect(there.status).toBe(200)

  const stranger = await login()
  const theirs = await createProduct(stranger.session, 'Not mine')
  for (const wrong of [theirs, setup.productId, 'nothing']) {
    expect(await copy(wrong, 400)).toMatchObject({
      error: { code: 'invalid_product_id' },
    })
  }
})

it('G4 and tenancy: the new routes are not there with flows off, nor for another account', async () => {
  const { setup, rule } = await newRule()
  const flow = await convert(setup, rule.id)
  await publishOk(setup, flow.id)
  await turnOff(setup, flow.id)
  const stranger = await login()
  const base = `/api/products/${setup.productId}`
  const routes: [string, string][] = [
    ['GET', `${base}/flows/${flow.id}/people`],
    ['GET', `${base}/flows/${flow.id}/people/message`],
    ['POST', `${base}/flows/${flow.id}/copy`],
    ['GET', `${base}/users/u_1/flows`],
    ['DELETE', `${base}/users/u_1/flows/${flow.id}`],
    ['POST', `${base}/rules/${rule.id}/convert`],
  ]
  for (const [method, path] of routes) {
    const body = path.endsWith('/copy') ? { product_id: 'x' } : undefined
    const off = await call(method, path, {
      session: setup.session,
      env: { ...env, PREVIEW_FEATURES: '' },
      body,
    })
    expect([path, off.status]).toEqual([path, 404])
    const other = await call(method, path, {
      session: stranger.session,
      env: flowsOn,
      body,
    })
    expect([path, other.status]).toEqual([path, 404])
  }
})
