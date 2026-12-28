import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { limits } from '../src/worker/limits'
import { continueMerge, tickMerges } from '../src/worker/pipeline/merge'
import { call } from './api'
import {
  clearRuns,
  flowMessages,
  flowOf,
  handle,
  liveFlow,
  message,
  newFlowSetup,
  pump,
  pumpEvents,
  runRows,
  textsSent,
  tickPump,
  wait,
  watchedDb,
} from './flows'
import { identify, readUser, track } from './ingest'
import {
  asha,
  guest,
  merge,
  mergeOk,
  seedEvents,
  usersIn,
  userTables,
} from './merge'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  newWebhookSetup,
  type Setup,
  sentBody,
} from './rules'
import {
  emailsSent,
  identifyOk,
  linkOf,
  newEmailSetup,
  pathOf,
  postForm,
  suppressionRows,
  v1,
} from './unsubscribe'
import { hour, minute, trackOk } from './waits'

/** KWIK-2552: "A is the same person as B" (docs/MERGE.md). */

beforeEach(async () => {
  await clearRuns()
  await env.DB.prepare('DELETE FROM user_merges').run()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const enter = (setup: Setup, user_id: string, more: object = {}) =>
  trackOk(setup, { event: 'cart_abandoned', user_id, ...more })

const errorOf = async (response: Response) => ({
  status: response.status,
  ...((await response.json()) as { error: { code: string } }).error,
})

/** On a fake email provider. The flow helpers that are used with it ask for nothing of a webhook. */
const newMail = async () =>
  (await newEmailSetup()) as Setup & Awaited<ReturnType<typeof newEmailSetup>>

/** `scheduled`, `skipped merged`, of one user. */
const messagesOf = async (productId: string, userId: string) =>
  (await deliveryRows(productId))
    .filter((row) => row.user_id === userId)
    .map(({ status, reason }) => [status, reason].filter(Boolean).join(' '))
    .sort()

async function cap(
  setup: Pick<Setup, 'session' | 'productId'>,
  messages: number,
  medium = 'webhook',
) {
  const path = `/api/products/${setup.productId}/message-caps/${medium}`
  const body = { messages, days: 7 }
  const response = await call('PUT', path, { session: setup.session, body })
  expect(response.status).toBe(200)
}

const welcome = (setup: Setup, more: object = {}) =>
  createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Welcome {{ user.traits.first_name | default: "you" }}' },
    ...more,
  })

/** `u_1 signed_up`, newest first, from the person's page. */
async function timeline(setup: Setup, userId: string): Promise<string[]> {
  const path = `/api/products/${setup.productId}/users/${userId}/timeline`
  const response = await call('GET', path, {
    session: setup.session,
    env: setup.env,
  })
  const { items } = (await response.json()) as {
    items: {
      type: string
      event?: { name: string }
      delivery?: { status: string }
    }[]
  }
  return items
    .map((item) =>
      [item.type, item.event?.name ?? item.delivery?.status]
        .filter(Boolean)
        .join(' '),
    )
    .sort()
}

it('R0, 8: two people with one address stay two, and a merge in another product changes nothing here', async () => {
  const setup = await newFlowSetup()
  const other = await newFlowSetup()
  await liveFlow(setup, flowOf([wait('w'), message('m', setup.channelId)]))
  await welcome(setup)
  await cap(setup, 1)
  for (const id of [guest, asha]) {
    await identifyOk(setup, id, { email: 'asha@example.com', phone: '1', id })
  }
  await mergeOk(other)

  for (const id of [guest, asha]) {
    await trackOk(setup, { event: 'signed_up', user_id: id })
    await enter(setup, id)
  }
  await pump(setup)
  await tickPump(setup, Date.now() + 2 * minute)
  for (const id of [guest, asha]) {
    expect(await messagesOf(setup.productId, id)).toEqual([
      'sent',
      'skipped frequency_cap',
    ])
    expect((await readUser(setup, id)).profile?.traits.id).toBe(id)
    expect(await timeline(setup, id)).toEqual([
      'event cart_abandoned',
      'event signed_up',
      'flow',
      'flow',
      'flow',
      'message sent',
      'message skipped',
    ])
  }
  expect(
    (await runRows(setup.productId))
      .map((run) => [run.user_id, run.status, run.exit_reason])
      .sort(),
  ).toEqual([
    [guest, 'finished', null],
    [asha, 'finished', null],
  ])
})

it('1, 2: one person is left, with B’s traits and what only A had', async () => {
  const setup = await newFlowSetup()
  await identifyOk(setup, guest, {
    first_name: 'Guest',
    city: 'Pune',
    cart: { items: [1] },
  })
  await identifyOk(setup, asha, { first_name: 'Asha', plan: 'pro' })
  expect(await mergeOk(setup)).toEqual({
    ok: true,
    user_id: asha,
    merged_user_id: guest,
    finished: true,
  })
  const traits = {
    first_name: 'Asha',
    plan: 'pro',
    city: 'Pune',
    cart: { items: [1] },
  }
  for (const id of [guest, asha]) {
    expect(await readUser(setup, id)).toMatchObject({
      user_id: asha,
      profile: { traits },
      merged: { user_ids: [guest], moving: false },
    })
  }
  expect(await usersIn('profiles', setup.productId)).toEqual([asha])
  // A retry of the call says the same, and changes nothing.
  expect(await mergeOk(setup)).toMatchObject({ user_id: asha, finished: true })
})

it('1: a person who has nothing yet may be named by the app, not by a person on a screen', async () => {
  const setup = await newFlowSetup()
  await identifyOk(setup, guest, { city: 'Pune' })
  const path = `/api/products/${setup.productId}/users/${guest}/merge`
  const { session } = setup
  const nobody = { into_user_id: 'u_nobody' }
  expect(
    (await call('GET', `${path}?into_user_id=u_nobody`, { session })).status,
  ).toBe(404)
  expect((await call('POST', path, { session, body: nobody })).status).toBe(404)
  await mergeOk(setup)
  expect((await readUser(setup, asha)).profile?.traits).toEqual({
    city: 'Pune',
  })
})

const none = null
it.each([
  // [A, B] → the merged person
  ['marketing', none, 'marketing'],
  ['everything', none, 'everything'],
  [none, 'marketing', 'marketing'],
  [none, 'everything', 'everything'],
  ['marketing', 'everything', 'everything'],
  ['everything', 'marketing', 'everything'],
  ['marketing', 'marketing', 'marketing'],
  [none, none, none],
] as const)(
  '3: A unsubscribed from %s and B from %s: the person from %s',
  async (a, b, wanted) => {
    const base = await newMail()
    const setup = {
      ...base,
      env: { ...base.env, PREVIEW_FEATURES: 'flows,transactional' },
    }
    await identifyOk(setup, guest, { email: 'guest@example.com' })
    await identifyOk(setup, asha, { email: 'asha@example.com' })
    for (const [user_id, reach] of [
      [guest, a],
      [asha, b],
    ]) {
      if (!reach) continue
      const body = { user_id, medium: 'email', reach }
      expect((await v1(setup, 'unsubscribe', body)).status).toBe(200)
    }
    await mergeOk(setup)
    expect(
      (await suppressionRows(setup.productId)).map((row) => [
        row.user_id,
        row.reach,
      ]),
    ).toEqual(wanted ? [[asha, wanted]] : [])
    const html = { subject: 'Hi', html: '<p>Hi</p>' }
    for (const transactional of [false, true]) {
      const response = await call(
        'POST',
        `/api/products/${setup.productId}/rules`,
        {
          session: setup.session,
          env: setup.env,
          body: {
            name: 'Hi',
            event_name: 'signed_up',
            channel_id: setup.channelId,
            message: html,
            transactional,
          },
        },
      )
      expect(response.status, await response.clone().text()).toBe(201)
    }
    await trackOk(setup, { event: 'signed_up', user_id: guest })
    await pump(setup)
    expect(await messagesOf(setup.productId, asha)).toEqual(
      {
        none: ['sent', 'sent'],
        marketing: ['sent', 'skipped unsubscribed'],
        everything: ['skipped unsubscribed', 'skipped unsubscribed'],
      }[wanted ?? 'none'],
    )
  },
)

it('3: an unsubscribe of A’s address stops the person at B’s address too, and A’s old link still works', async () => {
  const setup = await newMail()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { subject: 'Hi', html: '<p>Hi</p>' },
  })
  await identifyOk(setup, 'g2', { email: 'g2@example.com' })
  await trackOk(setup, { event: 'signed_up', user_id: 'g2' })
  await pump(setup)
  const link = linkOf(emailsSent(setup.provider)[0])
  await identifyOk(setup, 'b2', { email: 'b2@example.com' })
  await mergeOk(setup, 'g2', 'b2')
  expect(await suppressionRows(setup.productId)).toEqual([])
  expect(
    (await postForm(pathOf(link), 'List-Unsubscribe=One-Click')).status,
  ).toBe(200)
  expect(await suppressionRows(setup.productId)).toMatchObject([
    { user_id: 'b2', source: 'link' },
  ])

  await identifyOk(setup, guest, { email: 'guest@example.com' })
  await identifyOk(setup, asha, { email: 'asha@example.com' })
  const addresses = { addresses: ['guest@example.com'], medium: 'email' }
  expect((await v1(setup, 'unsubscribe', addresses)).status).toBe(200)
  await mergeOk(setup)
  await trackOk(setup, { event: 'signed_up', user_id: asha })
  await pump(setup)
  expect(await messagesOf(setup.productId, asha)).toEqual([
    'skipped unsubscribed',
  ])
  expect(emailsSent(setup.provider)).toHaveLength(1)
})

it('4: A’s history shows on B’s timeline and counts for B’s cap, at whatever address it was got', async () => {
  const setup = await newMail()
  await cap(setup, 1, 'email')
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { subject: 'Hi', html: '<p>Hi</p>' },
  })
  await identifyOk(setup, guest, { email: 'guest@example.com' })
  await identifyOk(setup, asha, { email: 'asha@example.com' })
  await trackOk(setup, { event: 'signed_up', user_id: guest })
  await pump(setup)
  await mergeOk(setup)
  expect(await timeline(setup, asha)).toEqual([
    'event signed_up',
    'message sent',
  ])
  await trackOk(setup, { event: 'signed_up', user_id: asha })
  await pump(setup)
  expect(await messagesOf(setup.productId, asha)).toEqual([
    'sent',
    'skipped frequency_cap',
  ])
  // Somebody else with A's old address has places of their own, less what that address got.
  expect(emailsSent(setup.provider)).toHaveLength(1)
})

it('4: what A did counts for B’s exit events, conditions and "unless"', async () => {
  const setup = await newFlowSetup()
  await liveFlow(
    setup,
    flowOf([wait('w', 3600), message('m', setup.channelId)]),
  )
  await liveFlow(setup, {
    trigger: { event: 'signed_up' },
    steps: [
      wait('w', 3600),
      {
        id: 'c',
        type: 'condition',
        all: [{ event: 'app_opened', op: 'happened' }],
        yes: [message('yes', setup.channelId)],
        no: [message('no', setup.channelId)],
      },
    ],
  })
  await welcome(setup, { wait_seconds: 3600, unless_event: 'app_opened' })
  await enter(setup, asha)
  await trackOk(setup, { event: 'signed_up', user_id: asha })
  await pump(setup)
  const later = new Date(Date.now() + 1).toISOString()
  await trackOk(setup, {
    event: 'order_paid',
    user_id: guest,
    occurred_at: later,
  })
  await trackOk(setup, {
    event: 'app_opened',
    user_id: guest,
    occurred_at: later,
  })
  await pump(setup)
  await mergeOk(setup)
  await tickPump(setup, Date.now() + 2 * hour)
  expect(textsSent(setup)).toEqual(['yes'])
  expect(
    (await runRows(setup.productId))
      .map((run) => String(run.exit_reason))
      .sort(),
  ).toEqual(['exit_event_happened', 'null'])
  expect(await messagesOf(setup.productId, asha)).toEqual([
    'sent',
    'skipped unless_event_happened',
  ])
})

it('5: both inside one flow that takes a person once: B’s place stays, A’s ends as merged, one message goes', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([wait('w'), message('m', setup.channelId)]))
  await enter(setup, guest, { event_id: 'a' })
  await enter(setup, asha, { event_id: 'b' })
  await pump(setup)
  await mergeOk(setup)
  const places = async () =>
    (await runRows(setup.productId))
      .map((run) => [run.event_id, run.user_id, run.status, run.exit_reason])
      .sort()
  expect(await places()).toEqual([
    ['a', asha, 'ended', 'merged'],
    ['b', asha, 'active', null],
  ])
  // They are inside once, whichever id the next event names.
  await enter(setup, guest, { event_id: 'c' })
  await pump(setup)
  expect(await places()).toHaveLength(2)
  await tickPump(setup, Date.now() + 2 * minute)
  expect(textsSent(setup)).toEqual(['m'])
  expect(sentBody(setup.receiver).user.id).toBe(asha)
  expect(await places()).toContainEqual(['b', asha, 'finished', null])
})

it('5: a message of the place that ends does not go, and only A inside goes on as B', async () => {
  const setup = await newFlowSetup()
  await liveFlow(
    setup,
    flowOf([
      message('m', setup.channelId),
      wait('w'),
      message('n', setup.channelId),
    ]),
  )
  await enter(setup, asha)
  await enter(setup, guest)
  await pumpEvents(setup)
  // Both first messages are on the queue as the two become one.
  await mergeOk(setup)
  await pump(setup)
  await tickPump(setup, Date.now() + 2 * minute)
  expect(textsSent(setup)).toEqual(['m', 'n'])
  expect(await flowMessages(setup.productId)).toEqual([
    'm sent',
    'm skipped merged',
    'n sent',
  ])

  await enter(setup, 'guest_2')
  await pump(setup)
  await identifyOk(setup, 'b_2', { first_name: 'B' })
  await mergeOk(setup, 'guest_2', 'b_2')
  await tickPump(setup, Date.now() + 2 * minute)
  expect(await messagesOf(setup.productId, 'b_2')).toEqual(['sent', 'sent'])
})

it('5: places in a flow for every event, or for another order, both go on', async () => {
  const setup = await newFlowSetup()
  const keyed = {
    ...setup,
    env: { ...setup.env, PREVIEW_FEATURES: 'flows,flow_key' },
  }
  const every = flowOf([wait('w'), message('every', setup.channelId)], {
    entry: 'every_time',
  })
  await liveFlow(setup, { ...every, trigger: { event: 'signed_up' } })
  const flow = await liveFlow(
    setup,
    flowOf([wait('w'), message('one', setup.channelId)]),
  )
  for (const id of [guest, asha]) {
    await trackOk(setup, { event: 'signed_up', user_id: id })
    await enter(setup, id)
  }
  await pump(keyed)
  // As a flow with a key leaves them: two orders.
  await env.DB.prepare(
    "UPDATE flow_runs SET run_key = 'order ' || user_id WHERE flow_id = ?1",
  )
    .bind(flow.id)
    .run()
  await mergeOk(setup)
  expect((await runRows(setup.productId)).map((run) => run.status)).toEqual(
    Array(4).fill('active'),
  )
  await tickPump(setup, Date.now() + 2 * minute)
  expect(textsSent(setup).sort()).toEqual(['every', 'every', 'one', 'one'])
})

it('6: whatever comes for A later is B’s, and deciding is about B', async () => {
  const setup = await newFlowSetup()
  await welcome(setup)
  await identifyOk(setup, asha, { first_name: 'Asha' })
  await mergeOk(setup)
  await identifyOk(setup, guest, { city: 'Pune', first_name: 'Asha R' })
  await trackOk(setup, {
    event: 'signed_up',
    user_id: guest,
    traits: { plan: 'pro' },
  })
  expect(
    (await v1(setup, 'unsubscribe', { user_id: guest, medium: 'email' }))
      .status,
  ).toBe(200)
  await pump(setup)
  expect((await readUser(setup, asha)).profile?.traits).toEqual({
    first_name: 'Asha R',
    city: 'Pune',
    plan: 'pro',
  })
  expect(textsSent(setup)).toEqual(['Welcome Asha R'])
  expect(sentBody(setup.receiver).user.id).toBe(asha)
  expect(await suppressionRows(setup.productId)).toMatchObject([
    { user_id: asha },
  ])
  for (const table of ['events', 'deliveries', 'profiles']) {
    expect(await usersIn(table, setup.productId), table).toEqual([asha])
  }
  // A list asked with the old id finds them.
  for (const list of ['events', 'deliveries']) {
    const path = `/api/products/${setup.productId}/${list}?user_id=${guest}`
    expect(
      await (await call('GET', path, { session: setup.session })).text(),
      list,
    ).toContain(asha)
  }
})

it('6: without flows a later event is stored for B just the same', async () => {
  const base = await newWebhookSetup()
  const setup = { ...base, env: { ...base.env, PREVIEW_FEATURES: '' } }
  await mergeOk(setup)
  await trackOk(setup, { event: 'opened', user_id: guest })
  await drainAll(setup)
  expect(await usersIn('events', setup.productId)).toEqual([asha])
  expect(await usersIn('profiles', setup.productId)).toEqual([asha])
})

it('6: traits that were on the way as the two were merged only fill gaps', async () => {
  const setup = await newFlowSetup()
  await identifyOk(setup, asha, { first_name: 'Asha', plan: 'pro' })
  await trackOk(setup, {
    event: 'opened',
    user_id: guest,
    traits: { first_name: 'Guest', plan: null, city: 'Pune' },
  })
  await new Promise((done) => setTimeout(done, 5))
  await mergeOk(setup)
  await pump(setup)
  expect((await readUser(setup, asha)).profile?.traits).toEqual({
    first_name: 'Asha',
    plan: 'pro',
    city: 'Pune',
  })
})

it('6: a loop is refused, a chain ends in one person, and a second home is refused', async () => {
  const setup = await newFlowSetup()
  await identifyOk(setup, 'a', { a: 1 })
  await identifyOk(setup, 'b', { b: 1 })
  await identifyOk(setup, 'c', { c: 1 })
  await enter(setup, 'a')
  await pump(setup)
  await mergeOk(setup, 'a', 'b')
  expect(await errorOf(await merge(setup, 'b', 'a'))).toMatchObject({
    status: 409,
    code: 'merge_loop',
  })
  await mergeOk(setup, 'b', 'c')
  for (const [from, into] of [
    ['c', 'a'],
    ['c', 'b'],
  ] as const) {
    expect(await errorOf(await merge(setup, from, into))).toMatchObject({
      status: 409,
      code: 'merge_loop',
    })
  }
  expect(await errorOf(await merge(setup, 'a', 'd'))).toMatchObject({
    status: 409,
    code: 'already_merged',
  })
  expect(await errorOf(await merge(setup, 'x', 'x'))).toMatchObject({
    status: 400,
    code: 'invalid_into_user_id',
  })
  // Into an old id is into the person it is part of.
  expect(await mergeOk(setup, 'd', 'a')).toMatchObject({ user_id: 'c' })
  await enter(setup, 'a')
  await pump(setup)
  expect(await readUser(setup, 'a')).toMatchObject({
    user_id: 'c',
    profile: { traits: { a: 1, b: 1, c: 1 } },
  })
  expect(await usersIn('events', setup.productId)).toEqual(['c'])
})

it('the API call needs a key with full access', async () => {
  const setup = await newFlowSetup()
  const created = await call('POST', `/api/products/${setup.productId}/keys`, {
    session: setup.session,
    body: { name: 'Site', scope: 'ingest' },
  })
  const { secret } = (await created.json()) as { secret: string }
  expect(await errorOf(await merge({ ...setup, key: secret }))).toMatchObject({
    status: 403,
    code: 'key_scope',
  })
})

it.each([guest, asha])(
  '7: deleting %s deletes the merged person, and keeps the unsubscribe for both ids',
  async (id) => {
    const setup = await newFlowSetup()
    await welcome(setup)
    await liveFlow(setup, flowOf([wait('w'), message('m', setup.channelId)]))
    for (const user_id of [guest, asha]) {
      await identifyOk(setup, user_id, { email: `${user_id}@example.com` })
      await trackOk(setup, { event: 'signed_up', user_id })
      await enter(setup, user_id)
    }
    await pump(setup)
    await v1(setup, 'unsubscribe', { user_id: guest, medium: 'email' })
    await mergeOk(setup)
    // As in the middle of a long merge: some rows still have the old id.
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE user_merges SET finished_at = NULL, lease_until = 0',
      ),
      env.DB.prepare(
        "UPDATE events SET user_id = ?2 WHERE product_id = ?1 AND name = 'signed_up'",
      ).bind(setup.productId, guest),
    ])
    const deleted = await call('DELETE', `/v1/users/${id}`, {
      headers: { authorization: `Bearer ${setup.key}` },
    })
    expect(deleted.status).toBe(200)
    const left: string[] = []
    for (const table of await userTables()) {
      if ((await usersIn(table, setup.productId)).length > 0) left.push(table)
    }
    expect(left).toEqual(['suppressions', 'user_merges'])
    expect(await suppressionRows(setup.productId)).toMatchObject([
      { user_id: asha },
    ])
    await tickPump(setup, Date.now() + 2 * minute)
    expect(textsSent(setup)).toHaveLength(2)
  },
)

it('every table with a user id is one this merge moves, or one docs/MERGE.md says it leaves', async () => {
  expect(await userTables()).toEqual([
    'approvals', // kept: what was asked, and it is `changed`
    'changes', // kept: what was done then
    'deliveries',
    'events',
    'flow_holdouts',
    'flow_run_steps',
    'flow_runs',
    'message_event_log', // kept: what was said then
    'message_events', // kept: the same
    'profiles',
    'provider_resumes',
    'suppressions',
    'user_merges',
  ])
  const setup = await newFlowSetup()
  await env.DB.batch(
    ['every_time', 'once_at_a_time'].flatMap((entry, i) => [
      env.DB.prepare(
        `INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry, status, created_at, updated_at)
         VALUES (?2, ?1, 'f', 'v', ?2, ?3, ?4, 'finished', 1, 1)`,
      ).bind(setup.productId, `r${i}_${setup.productId}`, guest, entry),
      env.DB.prepare(
        `INSERT INTO flow_run_steps (run_id, step_id, product_id, user_id, result, created_at) VALUES (?2, 's', ?1, ?3, 'done', 1)`,
      ).bind(setup.productId, `r${i}_${setup.productId}`, guest),
      env.DB.prepare(
        `INSERT INTO flow_holdouts (id, product_id, flow_id, event_id, user_id, created_at) VALUES (?2, ?1, 'f', ?2, ?3, 1)`,
      ).bind(setup.productId, `h${i}_${setup.productId}`, guest),
    ]),
  )
  await env.DB.prepare(
    "INSERT INTO provider_resumes (product_id, medium, user_id, at) VALUES (?1, 'email', ?2, 1)",
  )
    .bind(setup.productId, guest)
    .run()
  await enter(setup, guest)
  await pump(setup)
  await mergeOk(setup)
  for (const table of await userTables()) {
    if (table === 'user_merges') continue
    expect(await usersIn(table, setup.productId), table).not.toContain(guest)
  }
})

it('more than 10,000 events: accepted at once, decides as finished, stops half way and goes on', async () => {
  const setup = await newFlowSetup()
  const { productId, queue } = setup
  await seedEvents(productId, guest, limits.merge.eventsInCall + 15_000)
  await liveFlow(setup, flowOf([wait('w'), message('m', setup.channelId)]))
  await enter(setup, asha)
  await pump(setup)
  await enter(setup, guest, { event: 'order_paid' })
  await pump({ ...setup, env: setup.env })
  const response = await merge(setup)
  expect(response.status).toBe(202)
  expect(await response.json()).toMatchObject({ finished: false })

  const oldRows = async () =>
    await env.DB.prepare(
      'SELECT count(*) FROM events WHERE product_id = ?1 AND user_id = ?2',
    )
      .bind(productId, guest)
      .first<number>('count(*)')
  expect(await oldRows()).toBeGreaterThan(10_000)
  expect(await readUser(setup, guest)).toMatchObject({
    user_id: asha,
    merged: { moving: true },
  })

  const [first] = queue.take() as { type: string; id: string }[]
  expect(first).toMatchObject({ type: 'merge' })
  const id = first?.id ?? ''
  // It dies after some pages.
  let pages = 0
  const dying = watchedDb(setup.env, (run, sql) => {
    if (sql.startsWith('UPDATE events') && ++pages > 3)
      throw new Error('killed')
    return run()
  })
  await expect(continueMerge(dying, id, Date.now())).rejects.toThrow('killed')
  const half = (await oldRows()) ?? 0
  expect(half).toBeGreaterThan(0)
  expect(half).toBeLessThan(limits.merge.eventsInCall + 15_001)
  // An exit event A had sent counts, moved or not.
  await tickPump(setup, Date.now() + 2 * minute)
  expect(textsSent(setup)).toEqual([])

  // The cron finds it after its lease, not before.
  queue.take()
  expect(await tickMerges(setup.env, Date.now())).toBe(0)
  const later = Date.now() + limits.merge.leaseMs + 1
  expect(await tickMerges(setup.env, later)).toBe(1)
  let messages = 0
  for (let next = queue.take(); next.length > 0; next = queue.take()) {
    for (const body of next as { type: string; id: string }[]) {
      expect(body).toEqual({ type: 'merge', id })
      await continueMerge(setup.env, body.id, later)
      messages++
    }
  }
  expect(messages).toBeGreaterThan(1)
  expect(await oldRows()).toBe(0)
  expect((await readUser(setup, asha)) as object).toMatchObject({
    merged: { user_ids: [guest], moving: false },
  })
  // A repeat of its message does nothing.
  await continueMerge(setup.env, id, later)
  expect(queue.take()).toEqual([])
})

/** Runs `work` once for every D1 call it makes, with `other` just before that call. */
async function atEveryCall(
  prepare: () => Promise<{
    setup: Setup
    work: (env: Cloudflare.Env) => Promise<unknown>
    other: () => Promise<unknown>
    check: (at: string) => Promise<void>
  }>,
) {
  for (let at = 0; ; at++) {
    const { setup, work, other, check } = await prepare()
    let calls = 0
    const between = watchedDb(setup.env, async (run) => {
      if (calls++ === at) await other()
      return run()
    })
    // A write that finds the other one in its way is tried again, as the queue does.
    await work(between).catch(() => work(setup.env))
    if (calls <= at) return at
    await check(`before call ${at + 1}`)
  }
}

/** One person, one message for the event, and nothing left of the old id. */
const oneOfEach =
  (setup: Setup, sent = ['Welcome Asha', 'm']) =>
  async (at: string) => {
    await pump(setup)
    await continueMerges(setup)
    await tickPump(setup, Date.now() + 2 * minute)
    expect(textsSent(setup).sort(), at).toEqual(sent)
    for (const table of [
      'events',
      'deliveries',
      'profiles',
      'flow_runs',
      'flow_run_steps',
    ]) {
      expect(await usersIn(table, setup.productId), `${table} ${at}`).toEqual([
        asha,
      ])
    }
    expect(
      (await runRows(setup.productId)).filter(
        (run) => run.status === 'finished',
      ),
      at,
    ).toHaveLength(1)
  }

async function continueMerges(setup: Setup) {
  const { results } = await env.DB.prepare(
    'SELECT id FROM user_merges WHERE product_id = ?1 AND finished_at IS NULL',
  )
    .bind(setup.productId)
    .all<{ id: string }>()
  for (const { id } of results) await continueMerge(setup.env, id, Date.now())
  setup.queue.take()
}

async function racing() {
  const setup = await newFlowSetup()
  await welcome(setup)
  await liveFlow(setup, {
    ...flowOf([wait('w'), message('m', setup.channelId)]),
    trigger: { event: 'signed_up' },
  })
  await identifyOk(setup, asha, { first_name: 'Asha' })
  await trackOk(setup, {
    event: 'signed_up',
    user_id: guest,
    traits: { first_name: 'Guest' },
  })
  return setup
}

it('an event that arrives at any moment of the merge ends with B, once', async () => {
  const moments = await atEveryCall(async () => {
    const setup = await racing()
    return {
      setup,
      work: (at) => mergeOk({ ...setup, env: at }),
      // Events only: its messages go out after the merge.
      other: () => pumpEvents(setup),
      check: oneOfEach(setup),
    }
  })
  expect(moments).toBeGreaterThan(5)
}, 60_000)

/** As a long merge leaves it: they are one person, and the events have not moved. */
async function mergeLong(setup: Setup) {
  await mergeOk(setup)
  const { productId } = setup
  await env.DB.batch([
    env.DB.prepare(
      'UPDATE user_merges SET finished_at = NULL, lease_until = 0 WHERE product_id = ?1',
    ).bind(productId),
    env.DB.prepare('UPDATE events SET user_id = ?2 WHERE product_id = ?1').bind(
      productId,
      guest,
    ),
  ])
}

it.each([
  ['a merge', mergeOk],
  ['a long merge', mergeLong],
])(
  '%s at any moment of an event’s processing ends with B, once',
  async (_, mergeNow) => {
    const moments = await atEveryCall(async () => {
      const setup = await racing()
      // B is inside the flow already, so A's event must not give them a second place.
      const arriving = setup.queue.take()
      await trackOk(setup, { event: 'signed_up', user_id: asha })
      await pump(setup)
      setup.queue.sent.push(...arriving)
      return {
        setup,
        work: async (at) => {
          const [body] = setup.queue.sent
          await handle(at, body, Date.now())
          setup.queue.sent.shift()
          const next = [...setup.queue.sent]
          for (const one of next) await handle(at, one, Date.now())
          setup.queue.sent.splice(0, next.length)
        },
        other: () => mergeNow(setup),
        check: oneOfEach(setup, ['Welcome Asha', 'Welcome Asha', 'm']),
      }
    })
    expect(moments).toBeGreaterThan(5)
  },
  60_000,
)

it('a merge at any moment of a send neither loses nor repeats the message', async () => {
  const moments = await atEveryCall(async () => {
    const setup = await newFlowSetup()
    await welcome(setup)
    await identifyOk(setup, guest, { first_name: 'Asha' })
    await trackOk(setup, { event: 'signed_up', user_id: guest })
    await pumpEvents(setup)
    const [body] = setup.sends.take()
    return {
      setup,
      work: (at) => handle(at, body, Date.now()),
      other: () => mergeOk(setup),
      check: async (at) => {
        await tickPump(setup, Date.now() + 10 * minute)
        expect(textsSent(setup), at).toEqual(['Welcome Asha'])
        expect(await messagesOf(setup.productId, asha), at).toEqual(['sent'])
      },
    }
  })
  expect(moments).toBeGreaterThan(3)
}, 60_000)

it('a merge while the provider is asked: sent once, and it counts for B’s cap', async () => {
  const setup = await newFlowSetup()
  await cap(setup, 1)
  await welcome(setup)
  await trackOk(setup, { event: 'signed_up', user_id: guest })
  await pumpEvents(setup)
  const answer = globalThis.fetch
  let merged = false
  vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
    if (!merged) {
      merged = true
      await mergeOk(setup)
    }
    return answer(...request)
  })
  await pump(setup)
  await trackOk(setup, { event: 'signed_up', user_id: asha })
  await pump(setup)
  await tickPump(setup, Date.now() + 10 * minute)
  expect(await messagesOf(setup.productId, asha)).toEqual([
    'sent',
    'skipped frequency_cap',
  ])
  expect(textsSent(setup)).toHaveLength(1)
})

it('two merges and a changing profile at the same moment: one of them wins, and no trait is lost', async () => {
  const setup = await newFlowSetup()
  await identifyOk(setup, guest, { a: 1 })
  await identifyOk(setup, asha, { b: 1 })
  const [one, two, both] = await Promise.all([
    merge(setup, guest, asha),
    merge(setup, asha, guest),
    identify(setup, { user_id: guest, traits: { c: 1 } }),
  ])
  expect([one.status, two.status].sort()).toEqual([200, 409])
  expect(both.status).toBe(200)
  expect((await readUser(setup, guest)).profile?.traits).toEqual({
    a: 1,
    b: 1,
    c: 1,
  })
  expect((await track(setup, { event: 'x', user_id: guest })).status).toBe(202)
})
