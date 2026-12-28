import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { tick } from '../src/worker/pipeline/tick'
import { unsubscribeUrlFor } from '../src/worker/unsubscribe/token'
import { call } from './api'
import {
  clearRuns,
  type FlowJson,
  flowMessages,
  handle,
  type Problem,
  pump,
} from './flows'
import { callback, change, newWhatsApp, seconds } from './graph'
import { insertRow, productRows } from './retention'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  newWebhookSetup,
  type RuleJson,
  rulesPath,
  type SendIngest,
  type Setup,
} from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  newEmailSetup,
  postForm,
  suppressionRows,
  v1,
} from './unsubscribe'
import { hour, minute, tickAt, trackOk } from './waits'

/** Transactional messages and the reach of an unsubscribe (docs/UNSUBSCRIBE.md, "Kind of message"). */

beforeEach(clearRuns)

afterEach(() => {
  vi.unstubAllGlobals()
})

const both = 'flows,transactional'

/** The Worker of this setup with the switch on, or as before. */
const withSwitch = <T extends SendIngest>(setup: T, on = true): T => ({
  ...setup,
  env: { ...setup.env, PREVIEW_FEATURES: on ? both : 'flows' },
})

const kinds = ['marketing', 'transactional'] as const

const emailBody = (name: string, more: object = {}) => ({
  name,
  event_name: 'order_paid',
  message: { subject: name, html: `<p>${name}</p>` },
  ...more,
})

/** One rule of each kind on `order_paid`. */
async function bothRules(setup: EmailSetup) {
  for (const kind of kinds) {
    const response = await call('POST', rulesPath(setup.productId), {
      session: setup.session,
      env: withSwitch(setup).env,
      body: {
        ...emailBody(kind, { channel_id: setup.channelId, enabled: true }),
        ...(kind === 'transactional' ? { transactional: true } : {}),
      },
    })
    expect(response.status, await response.clone().text()).toBe(201)
  }
}

/** Which of the two rules' messages went out for one event of the user. */
async function sentTo(setup: EmailSetup, userId: string) {
  const before = emailsSent(setup.provider).length
  const eventId = await trackOk(setup, { event: 'order_paid', user_id: userId })
  await drainAll(setup)
  const rows = (await deliveryRows(setup.productId)).filter(
    (row) => row.event_id === eventId,
  )
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    if (row.status !== 'sent') {
      expect(row).toMatchObject({ status: 'skipped', reason: 'unsubscribed' })
    }
  }
  return emailsSent(setup.provider)
    .slice(before)
    .map((request) => String(request.json?.subject))
    .sort()
}

async function emailWorld() {
  const setup = withSwitch(await newEmailSetup())
  await bothRules(setup)
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  return setup
}

const whom = {
  user: { user_id: 'u_1' },
  address: { addresses: ['ASHA@example.com'] },
}

it.each([
  ['user', undefined, ['transactional']],
  ['user', 'marketing', ['transactional']],
  ['user', 'everything', []],
  ['address', undefined, ['transactional']],
  ['address', 'marketing', ['transactional']],
  ['address', 'everything', []],
] as const)(
  'an unsubscribe by %s with reach %s leaves %j; with the switch off it leaves nothing',
  async (by, reach, left) => {
    const setup = await emailWorld()
    expect(await sentTo(setup, 'u_1')).toEqual(['marketing', 'transactional'])
    const response = await v1(setup, 'unsubscribe', {
      medium: 'email',
      ...whom[by],
      ...(reach ? { reach } : {}),
    })
    expect(response.status).toBe(200)
    expect(await sentTo(setup, 'u_1')).toEqual(left)
    // Marked messages stay marked, and an unsubscribe holds for them too.
    expect(await sentTo(withSwitch(setup, false), 'u_1')).toEqual([])

    // The narrower one takes nothing back, whatever comes second.
    await v1(setup, 'unsubscribe', {
      medium: 'email',
      ...whom[by],
      reach: 'everything',
    })
    await v1(setup, 'unsubscribe', {
      medium: 'email',
      ...whom[by],
      reach: 'marketing',
    })
    expect(await sentTo(setup, 'u_1')).toEqual([])
    await v1(setup, 'resubscribe', { medium: 'email', ...whom[by] })
    expect(await sentTo(setup, 'u_1')).toEqual(['marketing', 'transactional'])
  },
)

it('refuses a reach it does not know, and stores nothing', async () => {
  const setup = await emailWorld()
  const response = await v1(setup, 'unsubscribe', {
    medium: 'email',
    user_id: 'u_1',
    reach: 'all',
  })
  expect(response.status).toBe(400)
  expect(await suppressionRows(setup.productId)).toEqual([])
})

it.each([
  ['link', ['transactional']],
  ['api', ['transactional']],
  ['provider', ['transactional']],
  ['reply', []],
  ['dashboard', []],
  ['address', ['transactional']],
])(
  'an unsubscribe from %s, stored before there was a reach, leaves %j',
  async (source, left) => {
    const setup = await emailWorld()
    const row = {
      product_id: setup.productId,
      medium: 'email',
      created_at: Date.now(),
    }
    await (source === 'address'
      ? insertRow('address_suppressions', {
          ...row,
          address: 'asha@example.com',
        })
      : insertRow('suppressions', { ...row, user_id: 'u_1', source }))
    expect(await sentTo(setup, 'u_1')).toEqual(left)
    expect(await sentTo(withSwitch(setup, false), 'u_1')).toEqual([])
  },
)

it('a transactional email has no unsubscribe header and no footer, also with the switch off', async () => {
  const setup = await emailWorld()
  await sentTo(setup, 'u_1')
  await sentTo(withSwitch(setup, false), 'u_1')
  const emails = emailsSent(setup.provider)
  expect(emails).toHaveLength(4)
  for (const { json, body } of emails) {
    const marketing = json?.subject === 'marketing'
    expect(/list-unsubscribe/i.test(body)).toBe(marketing)
    expect(body.includes('/u/')).toBe(marketing)
  }
  // Its link writes marketing, and so does the mail app's button.
  const link = await unsubscribeUrlFor(setup.env, {
    productId: setup.productId,
    medium: 'email',
    userId: 'u_1',
  })
  await postForm(new URL(String(link)).pathname, 'List-Unsubscribe=One-Click')
  expect(await sentTo(setup, 'u_1')).toEqual(['transactional'])
})

type Refused = { error: { code: string; field?: string; message: string } }

it('refuses the unsubscribe link in a transactional message, whichever of the two comes last', async () => {
  const setup = await emailWorld()
  const save = (method: string, path: string, body?: object) =>
    call(method, path, {
      session: setup.session,
      env: setup.env,
      body,
    })
  const withLink = {
    subject: 'Paid',
    html: '<a href="{{ unsubscribe_url }}">Stop</a>',
  }
  const channel = { channel_id: setup.channelId }
  const all = rulesPath(setup.productId)
  const made = await save('POST', all, {
    ...emailBody('Paid', channel),
    message: withLink,
    transactional: true,
  })
  expect(made.status).toBe(400)
  expect(((await made.json()) as Refused).error.message).toMatch(/unsubscribe/i)

  // Allowed as marketing, and then refused when only the kind changes.
  const plain = await save('POST', all, {
    ...emailBody('Paid', channel),
    message: withLink,
  })
  const { rule } = (await plain.json()) as { rule: RuleJson }
  const one = rulesPath(setup.productId, rule.id)
  expect(
    (await save('PATCH', one, { transactional: true, revision: 1 })).status,
  ).toBe(400)
  expect(
    (
      await save('PATCH', one, {
        transactional: true,
        message: { subject: 'Paid', html: '<p>Paid</p>' },
        revision: 1,
      })
    ).status,
  ).toBe(200)

  const flows = `/api/products/${setup.productId}/flows`
  const draft = {
    trigger: { event: 'order_paid' },
    steps: [
      {
        id: 'm1',
        type: 'message',
        ...channel,
        message: withLink,
        transactional: true,
      },
    ],
  }
  const flow = (
    (await (await save('POST', flows, { name: 'Paid', draft })).json()) as {
      flow: FlowJson
    }
  ).flow
  const check = (await (
    await save('GET', `${flows}/${flow.id}/check`, undefined)
  ).json()) as { problems: Problem[] }
  expect(check.problems).toMatchObject([
    { step_id: 'm1', message: expect.stringMatching(/unsubscribe/i) },
  ])
  expect((await save('POST', `${flows}/${flow.id}/publish`, {})).status).toBe(
    409,
  )
})

it('refuses a template the provider lists as marketing, on a live rule and at publish', async () => {
  const setup = withSwitch(await newWhatsApp())
  setup.graph.templates = ['UTILITY', 'MARKETING'].map((category) => ({
    name: category.toLowerCase(),
    language: 'en',
    status: 'APPROVED',
    category,
    components: [{ type: 'BODY', text: 'Hello' }],
  }))
  const body = (template_name: string, transactional: boolean) => ({
    channel_id: setup.channelId,
    message: { template_name, language: 'en' },
    transactional,
  })
  const save = (more: object) =>
    call('POST', rulesPath(setup.productId), {
      session: setup.session,
      env: setup.env,
      body: { name: 'Paid', event_name: 'paid', enabled: true, ...more },
    })
  expect((await save(body('utility', true))).status).toBe(201)
  expect((await save(body('marketing', false))).status).toBe(201)
  const refused = await save(body('marketing', true))
  expect(refused.status).toBe(400)
  expect(((await refused.json()) as Refused).error.message).toMatch(
    /marketing/i,
  )

  const publish = async (transactional: boolean) => {
    const flows = `/api/products/${setup.productId}/flows`
    const options = { session: setup.session, env: setup.env }
    const step = { id: 'm1', type: 'message', ...body('marketing', true) }
    const made = await call('POST', flows, {
      ...options,
      body: {
        name: 'Paid',
        draft: {
          trigger: { event: 'paid' },
          steps: [transactional ? step : { ...step, transactional: undefined }],
        },
      },
    })
    const { flow } = (await made.json()) as { flow: FlowJson }
    const answer = await call('POST', `${flows}/${flow.id}/publish`, {
      ...options,
      body: {},
    })
    return { status: answer.status, text: await answer.text() }
  }
  expect((await publish(false)).status).toBe(200)
  const stopped = await publish(true)
  expect(stopped.status).toBe(409)
  expect(stopped.text).toMatch(/marketing/i)
})

it('sends the transactional messages first when more is due than one minute can send', async () => {
  const setup = withSwitch(await newWebhookSetup())
  const rule = await createRuleOk(setup, {
    event_name: 'order_paid',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  const now = Date.now()
  const seed = async (of: string, count: number, transactional: number) => {
    await env.DB.prepare(
      `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id, status, due_at, attempts, created_at, updated_at, transactional)
       SELECT ?1 || value, ?2, ?3, ?1 || value, 'u', ?4, 'scheduled', ?5 + value, 0, ?5, ?5, ?6
       FROM json_each(?7)`,
    )
      .bind(
        of,
        setup.productId,
        rule.id,
        setup.channelId,
        // The transactional ones are due last.
        now - (transactional ? 1 : 2) * hour,
        transactional,
        JSON.stringify(Array.from({ length: count }, (_, i) => i)),
      )
      .run()
  }
  await seed('m', 1100, 0)
  await seed('t', 150, 1)
  const first = await tickAt(setup, now)
  expect(first.ids).toHaveLength(1000)
  expect(first.ids.slice(0, 150).every((id) => id.startsWith('t'))).toBe(true)
  expect(first.ids.slice(150).every((id) => id.startsWith('m'))).toBe(true)
  const rest = await tickAt(setup, now + minute)
  expect(rest.ids).toHaveLength(250)
})

it('a flow says the kind per message, and a run that comes to a transactional one goes first', async () => {
  const setup = await emailWorld()
  const flows = `/api/products/${setup.productId}/flows`
  const options = { session: setup.session, env: setup.env }
  const live = async (event: string, transactional: boolean) => {
    const step = {
      type: 'message',
      channel_id: setup.channelId,
      message: { subject: event, html: '<p>Hi</p>' },
    }
    const made = await call('POST', flows, {
      ...options,
      body: {
        name: event,
        draft: {
          trigger: { event },
          steps: [
            { id: 'w', type: 'wait', seconds: 60 },
            { ...step, id: 'a', ...(transactional ? { transactional } : {}) },
            { ...step, id: 'b' },
          ],
        },
      },
    })
    const { flow } = (await made.json()) as { flow: FlowJson }
    const answer = await call('POST', `${flows}/${flow.id}/publish`, {
      ...options,
      body: {},
    })
    expect(answer.status, await answer.clone().text()).toBe(200)
  }
  await live('news', false)
  await live('paid', true)
  await v1(setup, 'unsubscribe', { medium: 'email', user_id: 'u_1' })
  for (const event of ['news', 'paid']) {
    await trackOk(setup, { event, user_id: 'u_1' })
    await pump(setup as unknown as Setup)
  }
  const runs = (await productRows(setup.productId)).flow_runs ?? []
  expect(runs.map((run) => run.transactional).sort()).toEqual([0, 1])

  const later = Date.now() + 2 * minute
  await tick(setup.env, later)
  const queued = setup.queue.take() as { id: string }[]
  expect(queued.map(({ id }) => id)).toEqual([
    runs.find((run) => run.transactional === 1)?.id,
    runs.find((run) => run.transactional === 0)?.id,
  ])
  for (const body of queued) await handle(setup.env, body, later)
  await pump(setup as unknown as Setup, later)
  // The transactional one, and no other, although all four came up.
  expect(await flowMessages(setup.productId)).toEqual([
    'a sent',
    'a skipped unsubscribed',
    'b skipped unsubscribed',
    'b skipped unsubscribed',
  ])
  expect(emailsSent(setup.provider).map(({ json }) => json?.subject)).toEqual([
    'paid',
  ])
})

it('the page of the link promises no more than it does', async () => {
  const setup = await newEmailSetup()
  const link = await unsubscribeUrlFor(setup.env, {
    productId: setup.productId,
    medium: 'email',
    userId: 'u_1',
  })
  const title = async (of: EmailSetup) => {
    const response = await call('GET', new URL(String(link)).pathname, {
      env: of.env,
    })
    return /<h1[^>]*>([^<]*)/.exec(await response.text())?.[1]
  }
  const on = withSwitch(setup)
  expect(await title(on)).toMatch(/^Stop emails from/)
  await bothRules(on)
  expect(await title(on)).toMatch(/^Stop marketing emails from/)
  expect(await title(setup)).toMatch(/^Stop emails from/)
})

it('neither counts nor caps a transactional message', async () => {
  const setup = await emailWorld()
  const response = await call(
    'PUT',
    `/api/products/${setup.productId}/message-caps/email`,
    { session: setup.session, body: { messages: 1, days: 7 } },
  )
  expect(response.status).toBe(200)
  const ends = async () => {
    await trackOk(setup, { event: 'order_paid', user_id: 'u_1' })
    await drainAll(setup)
    return emailsSent(setup.provider).map(({ json }) => json?.subject)
  }
  // Had the first transactional one counted, one marketing message could not go.
  const count = (subjects: unknown[], kind: string) =>
    subjects.filter((subject) => subject === kind).length
  const once = await ends()
  expect([count(once, 'marketing'), count(once, 'transactional')]).toEqual([
    1, 1,
  ])
  const twice = await ends()
  expect([count(twice, 'marketing'), count(twice, 'transactional')]).toEqual([
    1, 2,
  ])
  const reasons = (await deliveryRows(setup.productId)).map((row) => row.reason)
  expect(reasons.filter(Boolean)).toEqual(['frequency_cap'])
})

const waId = '919800000000'

it('a STOP reaches everything, a link and the switch inside the app only marketing, and none narrows the other', async () => {
  const setup = withSwitch(await newWhatsApp())
  await insertRow('message_event_urls', {
    product_id: setup.productId,
    url: 'https://app.example.com/events',
    secret: 'sealed',
    created_at: 1,
    updated_at: 1,
  })
  await identifyOk(setup, 'u1', { phone: waId })
  await drainAll(setup)
  const at = Math.floor(Date.now() / 1000) * 1000
  const stopInside = (time: number) =>
    callback(
      setup,
      change(
        {
          user_preferences: [
            {
              wa_id: waId,
              category: 'marketing_messages',
              value: 'stop',
              timestamp: time / 1000,
            },
          ],
        },
        undefined,
        'user_preferences',
      ),
    )
  const typed = (time: number) =>
    callback(
      setup,
      change({
        messages: [
          {
            from: waId,
            timestamp: seconds(time),
            type: 'text',
            text: { body: 'STOP' },
          },
        ],
      }),
    )
  const reaches = async () =>
    ((await productRows(setup.productId)).suppressions ?? []).map(
      (row) => row.reach,
    )
  const told = async () => {
    const { message_events: rows = [] } = await productRows(setup.productId)
    await env.DB.prepare('DELETE FROM message_events').run()
    return rows.map((row) => JSON.parse(String(row.body)).reach)
  }
  await stopInside(at - 2 * minute)
  expect([await reaches(), await told()]).toEqual([
    ['marketing'],
    ['marketing'],
  ])
  // Written before it and arriving after: it still stops more.
  await typed(at - 3 * minute)
  expect([await reaches(), await told()]).toEqual([
    ['everything'],
    ['everything'],
  ])
  await stopInside(at - minute)
  const link = await unsubscribeUrlFor(setup.env, {
    productId: setup.productId,
    medium: 'whatsapp',
    userId: 'u1',
  })
  await call('POST', new URL(String(link)).pathname, { env: setup.env })
  expect([await reaches(), await told()]).toEqual([['everything'], []])
})

it('the page of a person sets exactly one of three states', async () => {
  const setup = await emailWorld()
  const path = `/api/products/${setup.productId}/users/u_1`
  const options = { session: setup.session, env: setup.env }
  const set = async (reach: string | null) => {
    const response = await call(
      reach ? 'POST' : 'DELETE',
      `${path}/suppressions/email${reach ? `?reach=${reach}` : ''}`,
      options,
    )
    expect(response.status).toBe(200)
    const shown = (await (await call('GET', path, options)).json()) as {
      unsubscribed: { reach: string }[]
    }
    return [
      shown.unsubscribed.map((row) => row.reach),
      await sentTo(setup, 'u_1'),
    ]
  }
  expect(await set('everything')).toEqual([['everything'], []])
  expect(await set('marketing')).toEqual([['marketing'], ['transactional']])
  // The address stopped from everything as well: the page still decides.
  await v1(setup, 'unsubscribe', {
    medium: 'email',
    ...whom.address,
    reach: 'everything',
  })
  expect(await sentTo(setup, 'u_1')).toEqual([])
  expect(await set('marketing')).toEqual([['marketing'], ['transactional']])
  expect(await set(null)).toEqual([[], ['marketing', 'transactional']])
})

it('the page of one person changes nothing for another at the same address', async () => {
  const setup = await emailWorld()
  await insertRow('message_event_urls', {
    product_id: setup.productId,
    url: 'https://app.example.com/events',
    secret: 'sealed',
    created_at: 1,
    updated_at: 1,
  })
  await identifyOk(setup, 'u_2', { email: 'Asha@example.com' })
  const stopAddress = () =>
    v1(setup, 'unsubscribe', {
      medium: 'email',
      ...whom.address,
      reach: 'everything',
    })
  const linkOf = async (userId: string) => {
    const url = await unsubscribeUrlFor(setup.env, {
      productId: setup.productId,
      medium: 'email',
      userId,
    })
    return new URL(String(url)).pathname
  }
  const title = async (userId: string) => {
    const response = await call('GET', await linkOf(userId), { env: setup.env })
    return /<h1[^>]*>([^<]*)/.exec(await response.text())?.[1]
  }
  /** What the page says of the person, what they get, and what their link says. */
  const state = async (userId: string) => {
    const response = await call(
      'GET',
      `/api/products/${setup.productId}/users/${userId}`,
      { session: setup.session, env: setup.env },
    )
    const { unsubscribed } = (await response.json()) as {
      unsubscribed: { reach: string; by_address: boolean }[]
    }
    return [
      unsubscribed.map((row) => [row.reach, row.by_address]),
      await sentTo(setup, userId),
      /marketing/.test(String(await title(userId))),
    ]
  }
  const nothing = [[['everything', true]], [], false]
  const noMarketing = [[['marketing', false]], ['transactional'], true]
  const choose = () =>
    call(
      'POST',
      `/api/products/${setup.productId}/users/u_1/suppressions/email?reach=marketing`,
      { session: setup.session, env: setup.env },
    )

  await stopAddress()
  // A click on a link is no such choice: it leaves the wider one of the address.
  await postForm(await linkOf('u_1'))
  expect(await state('u_1')).toEqual(nothing)
  await env.DB.prepare('DELETE FROM message_events').run()

  expect((await choose()).status).toBe(200)
  expect(await state('u_1')).toEqual(noMarketing)
  expect(await state('u_2')).toEqual(nothing)
  // Chosen again, it is no news.
  expect((await choose()).status).toBe(200)
  const { message_events = [], changes = [] } = await productRows(
    setup.productId,
  )
  const told = message_events
    .filter((row) => row.type === 'unsubscribed')
    .map((row) => JSON.parse(String(row.body)))
  expect(told).toMatchObject([{ reach: 'marketing', user_ids: ['u_1'] }])
  expect(changes.filter((row) => row.action === 'unsubscribed')).toHaveLength(1)

  // Stopped again after the choice, the address decides again.
  await stopAddress()
  expect(await state('u_1')).toEqual(nothing)
  expect(await state('u_2')).toEqual(nothing)
})

it('a stop inside the app keeps what the person chose on their page', async () => {
  const setup = withSwitch(await newWhatsApp())
  await identifyOk(setup, 'u1', { phone: waId })
  await drainAll(setup)
  await v1(setup, 'unsubscribe', {
    medium: 'whatsapp',
    addresses: [waId],
    reach: 'everything',
  })
  const path = `/api/products/${setup.productId}/users/u1`
  const options = { session: setup.session, env: setup.env }
  await call('POST', `${path}/suppressions/whatsapp?reach=marketing`, options)
  await callback(
    setup,
    change(
      {
        user_preferences: [
          {
            wa_id: waId,
            category: 'marketing_messages',
            value: 'stop',
            timestamp: Math.floor((Date.now() + minute) / 1000),
          },
        ],
      },
      undefined,
      'user_preferences',
    ),
  )
  expect(await (await call('GET', path, options)).json()).toMatchObject({
    unsubscribed: [
      { source: 'provider', reach: 'marketing', by_address: false },
    ],
  })
})

it('with the switch off nothing becomes transactional, and what is stays so until it is taken back', async () => {
  const setup = await emailWorld()
  const off = withSwitch(setup, false)
  const refused = await call('POST', rulesPath(setup.productId), {
    session: setup.session,
    env: off.env,
    body: {
      ...emailBody('New', { channel_id: setup.channelId }),
      transactional: true,
    },
  })
  expect(refused.status).toBe(400)
  expect(((await refused.json()) as Refused).error).toMatchObject({
    code: 'invalid_transactional',
  })

  const { rules = [] } = await productRows(setup.productId)
  const marked = rules.find((rule) => rule.name === 'transactional')
  const patch = (body: object) =>
    call('PATCH', rulesPath(setup.productId, String(marked?.id)), {
      session: setup.session,
      env: off.env,
      body,
    })
  const markedNow = async () =>
    ((await productRows(setup.productId)).rules ?? []).find(
      (rule) => rule.id === marked?.id,
    )?.transactional
  expect(
    (await patch({ revision: 1, name: 'transactional', wait_seconds: 0 }))
      .status,
  ).toBe(200)
  expect((await patch({ revision: 1, name: 'Paid' })).status).toBe(200)
  expect(await markedNow()).toBe(1)
  expect((await patch({ revision: 2, transactional: false })).status).toBe(200)
  expect(await markedNow()).toBe(0)
})

it('a message that waits follows its rule when the kind changes', async () => {
  const setup = withSwitch(await newWebhookSetup())
  const rule = await createRuleOk(setup, {
    event_name: 'order_paid',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    wait_seconds: 3600,
  })
  await trackOk(setup, { event: 'order_paid', user_id: 'u_1' })
  await drainAll(setup)
  const response = await call('PATCH', rulesPath(setup.productId, rule.id), {
    session: setup.session,
    env: setup.env,
    body: { transactional: true, revision: 1 },
  })
  expect(response.status).toBe(200)
  const { deliveries = [] } = await productRows(setup.productId)
  expect(deliveries).toMatchObject([{ status: 'scheduled', transactional: 1 }])
})

/** What a product that marks nothing gets, without the ids that differ each time. */
async function plainRun(on: boolean) {
  await clearRuns()
  const email = withSwitch(await newEmailSetup(), on)
  const rule = await createRuleOk(email, {
    ...emailBody('Paid'),
    event_name: 'order_paid',
    channel_id: email.channelId,
  })
  const people = ['kept', 'by_api', 'by_link', 'by_address', 'by_page']
  for (const id of people) {
    await identifyOk(email, id, { email: `${id}@example.com` })
  }
  await v1(email, 'unsubscribe', { medium: 'email', user_id: 'by_api' })
  await v1(email, 'unsubscribe', {
    medium: 'email',
    addresses: ['by_address@example.com'],
  })
  const link = await unsubscribeUrlFor(email.env, {
    productId: email.productId,
    medium: 'email',
    userId: 'by_link',
  })
  await postForm(new URL(String(link)).pathname)
  await call(
    'POST',
    `/api/products/${email.productId}/users/by_page/suppressions/email`,
    { session: email.session, env: email.env },
  )
  for (const id of [...people, 'nobody']) {
    await trackOk(email, { event: 'order_paid', user_id: id })
  }
  await drainAll(email)
  const plain = (text: string) =>
    text
      .replaceAll(email.productId, '<product>')
      .replaceAll(rule.id, '<rule>')
      .replace(/\/u\/[\w.-]+/g, '/u/<token>')
      .replace(/dlv_\w+/g, '<delivery>')
  return {
    sent: emailsSent(email.provider).map(({ body }) => plain(body)),
    ends: (await deliveryRows(email.productId))
      .map((row) => [row.user_id, row.status, row.reason].join(' '))
      .sort(),
  }
}

it('a product that marks nothing gets the same messages, skips and reasons, switch on or off', async () => {
  const off = await plainRun(false)
  expect(off.ends).toEqual([
    'by_address skipped unsubscribed',
    'by_api skipped unsubscribed',
    'by_link skipped unsubscribed',
    'by_page skipped unsubscribed',
    'kept sent ',
    'nobody skipped no_address',
  ])
  expect(off.sent).toHaveLength(1)
  expect(off.sent[0]).toMatch(/list-unsubscribe/i)
  expect(await plainRun(true)).toEqual(off)
})
