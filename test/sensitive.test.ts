import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyReceipts } from '../src/worker/pipeline/receipts'
import { sensitiveFrom } from '../src/worker/sensitive'
import { call, createProduct } from './api'
import { connectWebhookOk } from './channels'
import { type FlowJson, flowOf, pump, wait } from './flows'
import { connectMcp, createAgentKeyOk, type Mcp } from './mcp'
import { receiverUrl } from './receiver'
import { createRuleOk, deliveryRows, type Setup } from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  newEmailSetup,
} from './unsubscribe'
import { trackOk } from './waits'

/** KWIK-2551: a listed property or trait is dots wherever Catalyst shows it, and still works in conditions and is still sent (docs/EVENTS.md, "Sensitive values"). */

afterEach(() => {
  vi.unstubAllGlobals()
})

const dots = '••••'
/** What nobody may see. None of them is in another, or in anything else here. */
const secrets = {
  card: 'CARD-4242-4242',
  phone: 'PHONE-98765',
  order: 'ORDER-7731',
  code: 'CODE-55-XK',
  email: 'asha.rao@example.com',
}
const keys = [
  'properties.card',
  'properties.items.phone',
  'properties.order_id',
  'traits.code',
  'traits.email',
]
const properties = {
  card: secrets.card,
  order_id: secrets.order,
  plan: 'gold',
  items: [
    { phone: secrets.phone, qty: 2 },
    { phone: '', qty: 3 },
  ],
}

/** The names of the secrets in a text. */
const seen = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return Object.entries(secrets)
    .filter(([, secret]) => text.toLowerCase().includes(secret.toLowerCase()))
    .map(([name]) => name)
}

type Owner = Pick<Setup, 'session' | 'productId'>

function setKeys(owner: Owner, next: unknown, before: unknown = []) {
  return call('PUT', `/api/products/${owner.productId}/sensitive-keys`, {
    session: owner.session,
    body: { keys: next, before },
  })
}

/** A draft, with everything on that `setup.env` has on. */
async function newFlow(setup: EmailSetup, draft: unknown, publish = false) {
  const base = `/api/products/${setup.productId}/flows`
  const { session, env: on } = setup
  const made = await call('POST', base, {
    session,
    env: on,
    body: { name: 'Paid', draft },
  })
  expect(made.status, await made.clone().text()).toBe(201)
  const { flow } = (await made.json()) as { flow: FlowJson }
  if (publish) {
    const live = await call('POST', `${base}/${flow.id}/publish`, {
      session,
      env: on,
      body: {},
    })
    expect(live.status, await live.clone().text()).toBe(200)
  }
  return flow
}

type World = {
  setup: EmailSetup
  mcp: Mcp
  ruleId: string
  flowId: string
  /** By event id: the email of the first rule. */
  emails: Record<string, string>
  hookChannelId: string
}

const card = { path: 'properties.card', op: 'eq', value: 'CARD-4242-4242' }
const message = {
  subject: 'Card {{ event.properties.card }} on {{ event.properties.plan }}',
  html: '<p>{{ event.properties.items }} {{ user.traits.code }} {{ unsubscribe_url }}</p>',
}

/** One person and two events whose values are in every place a value can get to. */
async function newWorld(listed: string[]): Promise<World> {
  const setup = await newEmailSetup()
  setup.env.PREVIEW_FEATURES = 'flows,flow_key,message_conditions'
  setup.provider.on(receiverUrl, { status: 200 })
  const hook = await connectWebhookOk(setup.session, setup.productId)
  if (listed.length > 0) {
    expect((await setKeys(setup, listed)).status).toBe(200)
  }
  await identifyOk(setup, 'u_1', {
    email: secrets.email,
    code: secrets.code,
    city: 'Pune',
  })
  const rule = await createRuleOk(setup, {
    event_name: 'paid',
    // It holds, so a hidden value still decides.
    conditions: [card, { path: 'traits.code', op: 'eq', value: secrets.code }],
    channel_id: setup.channelId,
    message,
    enabled: true,
  })
  await createRuleOk(setup, {
    name: 'Not for them',
    event_name: 'paid',
    conditions: [{ ...card, value: 'another' }],
    channel_id: setup.channelId,
    message: { subject: 'x', html: 'x' },
    enabled: true,
  })
  await createRuleOk(setup, {
    name: 'To the server',
    event_name: 'paid',
    channel_id: hook.id,
    message: { text: 'Paid with {{ event.properties.card }}' },
    enabled: true,
  })
  const flow = await newFlow(
    setup,
    flowOf(
      [
        { id: 'm1', type: 'message', channel_id: setup.channelId, message },
        wait('w1', 3600),
        {
          id: 'c1',
          type: 'condition',
          all: [{ path: 'traits.code', op: 'eq', value: 'another' }],
          yes: [],
          no: [],
        },
      ],
      {
        trigger: { event: 'paid', conditions: [card] },
        key: 'properties.order_id',
      },
    ),
    true,
  )
  setup.provider.requests.length = 0
  const pumped = () => pump(setup as unknown as Setup)
  await trackOk(setup, {
    event: 'paid',
    user_id: 'u_1',
    event_id: 'e:1',
    properties,
  })
  await pumped()
  // The second email is refused, and the provider quotes what it got.
  const quoted = `Refused: ${Object.values(secrets).join(', ')}`
  setup.provider.on('/emails', {
    status: 422,
    body: { statusCode: 422, name: 'validation_error', message: quoted },
  })
  await trackOk(setup, {
    event: 'paid',
    user_id: 'u_1',
    event_id: 'e:2',
    properties,
  })
  await pumped()
  // The first is reported as bounced later, and the report quotes it too.
  await applyReceipts(
    setup.env,
    {
      type: 'receipts',
      product_id: setup.productId,
      receipts: [
        {
          id: 'resend_1',
          status: 'bounced',
          at: Date.now(),
          to: secrets.email,
          reason: quoted,
          detail: quoted,
        },
      ],
    } as never,
    Date.now(),
  )
  const emails = Object.fromEntries(
    (await deliveryRows(setup.productId))
      .filter((row) => row.rule_id === rule.id)
      .map((row) => [row.event_id, row.id]),
  )
  const { secret } = await createAgentKeyOk(setup, 'build')
  return {
    setup,
    mcp: await connectMcp(secret, setup.env),
    ruleId: rule.id,
    flowId: flow.id,
    emails,
    hookChannelId: hook.id,
  }
}

/** Every answer that shows a property, a trait, a filled-in message or a provider's words: the session API, which the screens show as it is, and the tools. */
async function everyAnswer(world: World): Promise<Record<string, string>> {
  const { setup, mcp, ruleId, flowId, emails } = world
  const { productId, session } = setup
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await call(method, `/api/products/${productId}${path}`, {
      session,
      env: setup.env,
      body,
    })
    const text = await response.text()
    expect([path, response.status, text]).toEqual([path, 200, text])
    return text
  }
  const tool = async (name: string, input?: Record<string, unknown>) => {
    const { isError, text } = await mcp.tool(name, input)
    expect([name, isError, text]).toEqual([name, false, text])
    return text
  }
  const preview = {
    event_name: 'paid',
    channel_id: setup.channelId,
    message,
  }
  const answers: Record<string, string> = {
    'api events': await api('GET', '/events'),
    'api people': await api('GET', '/users'),
    'api person': await api('GET', '/users/u_1'),
    'api timeline': await api('GET', '/users/u_1/timeline'),
    'api flows of a person': await api('GET', '/users/u_1/flows'),
    'api people at a step': await api('GET', `/flows/${flowId}/people/w1`),
    'api messages': await api('GET', '/deliveries'),
    'api message sent': await api('GET', `/deliveries/${emails['e:1']}`),
    'api message failed': await api('GET', `/deliveries/${emails['e:2']}`),
    'api home': await api('GET', '/status'),
    'api rule preview': await api('POST', '/rules/preview', preview),
    'api rule test': await api('POST', `/rules/${ruleId}/test`, {
      event_id: 'e:1',
    }),
    'api flow test': await api('POST', `/flows/${flowId}/test`, {
      event_id: 'e:1',
    }),
    'tool list_events': await tool('list_events'),
    'tool explain event': await tool('explain', { id: 'e:1' }),
    'tool list_messages': await tool('list_messages'),
    'tool explain message sent': await tool('explain', { id: emails['e:1'] }),
    'tool explain message failed': await tool('explain', { id: emails['e:2'] }),
    'tool get_person': await tool('get_person', { user_id: 'u_1' }),
    'tool list_flow_people': await tool('list_flow_people', {
      flow_id: flowId,
      step_id: 'w1',
    }),
    'tool preview_message': await tool('preview_message', preview),
    'tool test_rule': await tool('test_rule', {
      rule_id: ruleId,
      event_id: 'e:1',
    }),
    'tool test_flow': await tool('test_flow', {
      flow_id: flowId,
      event_id: 'e:1',
    }),
  }

  // The approval page of a rule and of a flow shows the message filled in.
  const off = await createRuleOk(setup, {
    name: 'Off',
    event_name: 'paid',
    channel_id: setup.channelId,
    message,
    enabled: false,
  })
  const askedRule = JSON.parse(
    await tool('turn_on_rule', { rule_id: off.id, revision: 1 }),
  )
  answers['api approval of a rule'] = await api(
    'GET',
    `/approvals/${askedRule.approval_id}`,
  )
  const draft = await newFlow(
    setup,
    flowOf(
      [{ id: 'm1', type: 'message', channel_id: setup.channelId, message }],
      { trigger: { event: 'paid' } },
    ),
  )
  const askedFlow = JSON.parse(
    await tool('publish_flow', { flow_id: draft.id, revision: draft.revision }),
  )
  expect(askedFlow.status, JSON.stringify(askedFlow)).toBe('needs_approval')
  answers['api approval of a flow'] = await api(
    'GET',
    `/approvals/${askedFlow.approval_id}`,
  )
  answers['tool get_approval'] = await tool('get_approval', {
    approval_id: askedFlow.approval_id,
  })
  answers['api changes'] = await api('GET', '/changes')
  answers['api channels'] = await api('GET', '/channels')
  return answers
}

/** What Catalyst wrote down besides the events and the traits themselves. */
async function stored(productId: string) {
  const { results } = await env.DB.prepare(
    `SELECT rendered, reason, last_error FROM deliveries WHERE product_id = ?1
     UNION ALL SELECT reason, NULL, NULL FROM bounced_addresses WHERE product_id = ?1
     UNION ALL SELECT status_reason, NULL, NULL FROM channels WHERE product_id = ?1`,
  )
    .bind(productId)
    .all()
  return JSON.stringify(results)
}

describe('every place', () => {
  it('shows the values of a product that lists none', async () => {
    const world = await newWorld([])
    const answers = await everyAnswer(world)
    // Without this the next test would prove nothing. What shows none here:
    // the log holds no value of a person, a channel and an approval's state neither.
    expect(
      Object.keys(answers).filter((name) => seen(answers[name]).length === 0),
    ).toEqual(['tool get_approval', 'api changes', 'api channels'])
    expect(seen(await stored(world.setup.productId))).toEqual(
      Object.keys(secrets),
    )
  })

  it('shows dots for a listed one, and the rest as it is', async () => {
    const world = await newWorld(keys)
    const answers = await everyAnswer(world)
    /** What a person wrote into a condition is a setting, shown as it is. */
    const settings = (text: string) =>
      text
        .replaceAll(`"value":"${secrets.card}"`, '')
        .replaceAll(`"value":"${secrets.code}"`, '')
    for (const [name, text] of Object.entries(answers)) {
      expect([name, seen(settings(text))]).toEqual([name, []])
    }
    expect(seen(await stored(world.setup.productId))).toEqual([])
    const [event] = JSON.parse(answers['api events'] ?? '').events
    expect(event.properties).toEqual({
      card: dots,
      order_id: dots,
      plan: 'gold',
      items: [
        { phone: dots, qty: 2 },
        // Nothing is there to hide, and Test has to say so.
        { phone: '', qty: 3 },
      ],
    })
    expect(JSON.parse(answers['api person'] ?? '')).toMatchObject({
      profile: { traits: { email: dots, code: dots, city: 'Pune' } },
      bounced: [{ medium: 'email', address: dots }],
    })
    expect(answers['tool explain event']).toContain(
      `properties.card was ${JSON.stringify(dots).slice(1, -1)}`,
    )
    const { delivery } = JSON.parse(answers['api message sent'] ?? '')
    expect(delivery).toMatchObject({
      to_address: dots,
      rendered: { subject: `Card ${dots} on gold` },
    })
    expect(answers['api people at a step']).toContain(
      `"key":{"path":"properties.order_id","value":"${dots}"}`,
    )
  })

  it('decides with the real value, and sends it to the person and to the customer’s own webhook', async () => {
    const { setup } = await newWorld(keys)
    const [first] = emailsSent(setup.provider)
    expect(first?.json?.subject).toBe(`Card ${secrets.card} on gold`)
    expect(first?.json?.to).toEqual([secrets.email])
    expect(seen(first?.body)).toEqual(['card', 'phone', 'code', 'email'])
    // Two from the rule, and one from the flow, where the order is still inside
    // when it comes again. The rule for another card sent nothing.
    expect(emailsSent(setup.provider)).toHaveLength(3)
    const hooks = setup.provider.requests.filter((one) =>
      one.url.startsWith(receiverUrl),
    )
    expect(hooks).toHaveLength(2)
    expect(hooks[0]?.json).toMatchObject({
      text: `Paid with ${secrets.card}`,
      event: { properties },
    })
  })

  it('R0: with nothing listed the stored copy is what was sent, and listing changes no message, skip or reason', async () => {
    const outcome = async ({ setup }: World) => {
      const { results } = await env.DB.prepare(
        'SELECT outcomes FROM events WHERE product_id = ?1 ORDER BY event_id',
      )
        .bind(setup.productId)
        .all<{ outcomes: string }>()
      const rows = await deliveryRows(setup.productId)
      return {
        rows,
        /** By event: what each rule and flow did, without their ids. */
        did: results.map(({ outcomes }) =>
          (JSON.parse(outcomes) as { result: string }[]).map((o) => o.result),
        ),
        messages: rows
          .map((row) => `${row.event_id} ${row.status} ${row.attempts}`)
          .sort(),
        sent: emailsSent(setup.provider).map(({ json }) => [
          json?.to,
          json?.subject,
        ]),
      }
    }
    const nothing = await outcome(await newWorld([]))
    const listed = await outcome(await newWorld(keys))
    expect(listed.did).toEqual(nothing.did)
    expect(nothing.did[0]).toContain('condition_failed')
    expect(listed.messages).toEqual(nothing.messages)
    expect(listed.sent).toEqual(nothing.sent)
    const copy = nothing.rows.find((row) => row.rendered?.includes('subject'))
    expect(JSON.parse(copy?.rendered ?? '')).toMatchObject({
      subject: `Card ${secrets.card} on gold`,
    })
  })

  it('"Send to me" sends dots, so nobody reads a value by sending it to themselves', async () => {
    const { setup, flowId } = await newWorld(keys)
    setup.provider.on('/emails', { status: 200, body: { id: 'mine' } })
    setup.provider.requests.length = 0
    const read = await call(
      'GET',
      `/api/products/${setup.productId}/flows/${flowId}`,
      { session: setup.session, env: setup.env },
    )
    const { revision } = ((await read.json()) as { flow: FlowJson }).flow
    const response = await call(
      'POST',
      `/api/products/${setup.productId}/flows/${flowId}/send`,
      {
        session: setup.session,
        env: setup.env,
        body: {
          event_id: 'e:1',
          trait: 'email',
          to: 'me@example.com',
          revision,
        },
      },
    )
    expect(response.status, await response.clone().text()).toBe(200)
    const [mine] = emailsSent(setup.provider)
    expect(mine?.json?.subject).toBe(`Card ${dots} on gold`)
    expect(seen(mine?.body)).toEqual([])
  })
})

it('a missing sensitive value is still missing, in Test and when it is sent', async () => {
  const setup = await newEmailSetup()
  expect((await setKeys(setup, ['properties.card'])).status).toBe(200)
  await identifyOk(setup, 'u_1', { email: secrets.email })
  const rule = await createRuleOk(setup, {
    event_name: 'paid',
    channel_id: setup.channelId,
    message: { ...message, html: 'x' },
    enabled: true,
  })
  await trackOk(setup, {
    event: 'paid',
    user_id: 'u_1',
    event_id: 'e:1',
    properties: { plan: 'gold' },
  })
  await pump(setup as unknown as Setup)
  expect(await deliveryRows(setup.productId)).toMatchObject([
    { status: 'skipped', reason: 'missing_variable' },
  ])
  const test = await call(
    'POST',
    `/api/products/${setup.productId}/rules/${rule.id}/test`,
    { session: setup.session, body: { event_id: 'e:1' } },
  )
  expect(await test.text()).toContain('"missing":["event.properties.card"]')
})

describe('the list', () => {
  const list = (length: number) =>
    Array.from({ length }, (_, index) => `properties.p${index}`)

  it('takes 50 values and refuses 51, and what is no property or trait', async () => {
    const setup = await newEmailSetup()
    const refused = async (next: unknown) => {
      const response = await setKeys(setup, next)
      const { error } = (await response.json()) as {
        error: { message: string }
      }
      return [response.status, error.message]
    }
    expect(await refused(list(51))).toEqual([400, 'List at most 50 values.'])
    for (const wrong of ['card', 'properties.', 'user.traits.x', '']) {
      expect(await refused([wrong])).toEqual([
        400,
        'Start each value with properties. or traits., like properties.card_number or traits.phone.',
      ])
    }
    const saved = await setKeys(setup, list(50))
    expect(saved.status).toBe(200)
    expect(await saved.json()).toEqual({ keys: list(50) })
  })

  it('is not saved over what somebody else saved, and is logged by name', async () => {
    const setup = await newEmailSetup()
    expect((await setKeys(setup, ['traits.code'])).status).toBe(200)
    const late = await setKeys(setup, ['properties.card'])
    expect(late.status).toBe(409)
    expect(await late.json()).toMatchObject({ error: { code: 'list_changed' } })
    expect(
      (await setKeys(setup, ['properties.card'], ['traits.code'])).status,
    ).toBe(200)
    const log = await call('GET', `/api/products/${setup.productId}/changes`, {
      session: setup.session,
    })
    const { changes } = (await log.json()) as {
      changes: { action: string; by: object; details: object }[]
    }
    expect(changes.slice(0, 2)).toMatchObject([
      {
        action: 'edited',
        by: { type: 'person' },
        details: {
          fields: ['sensitive_keys'],
          added: ['properties.card'],
          removed: ['traits.code'],
        },
      },
      { details: { added: ['traits.code'] } },
    ])
  })

  it('an agent reads it with the days, and cannot change either', async () => {
    const setup = await newEmailSetup()
    expect((await setKeys(setup, ['traits.code'])).status).toBe(200)
    const { secret } = await createAgentKeyOk(setup, 'build')
    const mcp = await connectMcp(secret, setup.env)
    expect((await mcp.tool('check_setup')).json).toMatchObject({
      sensitive_keys: ['traits.code'],
      kept_days: { events: 90, messages: 180 },
    })
    const { tools } = await mcp.client.listTools()
    expect(
      tools
        .filter((one) =>
          /sensitive|retention|_days/.test(
            one.name + JSON.stringify(one.inputSchema),
          ),
        )
        .map((one) => one.name),
    ).toEqual([])
    for (const [path, body] of [
      ['sensitive-keys', { keys: [], before: ['traits.code'] }],
      [
        'retention',
        {
          event_days: 31,
          message_days: 31,
          removes: { events: 0, messages: 0, flow_rows: 0 },
        },
      ],
    ] as const) {
      const response = await call(
        'PUT',
        `/api/products/${setup.productId}/${path}`,
        { headers: { authorization: `Bearer ${secret}` }, body },
      )
      expect([path, response.status]).toEqual([path, 401])
    }
    const row = await env.DB.prepare(
      'SELECT sensitive_keys, event_days FROM products WHERE id = ?1',
    )
      .bind(setup.productId)
      .first()
    expect(row).toEqual({ sensitive_keys: '["traits.code"]', event_days: null })
  })

  it('belongs to its product', async () => {
    const setup = await newEmailSetup()
    const other = await createProduct(setup.session, 'Other')
    expect((await setKeys(setup, ['traits.code'])).status).toBe(200)
    const read = await call('GET', `/api/products/${other}/sensitive-keys`, {
      session: setup.session,
    })
    expect(await read.json()).toEqual({ keys: [] })
  })
})

describe('what a provider quotes', () => {
  const words = (text: string, value: unknown) =>
    sensitiveFrom(['properties.card']).words(text, {
      properties: { card: value },
      traits: {},
    })
  it.each([
    ['as it is', 'No "4242" here: 4242.', 4242, 'No "••••" here: ••••.'],
    ['short, inside another word', 'Error 142', '42', 'Error 142'],
    ['as JSON', 'got {"a":"x\\"y-zz"}', 'x"y-zz', 'got {"a":"••••"}'],
    ['as HTML', 'got &lt;b&gt;hi', '<b>hi', 'got ••••'],
    [
      'in a list',
      'got first and second',
      ['first', 'second'],
      'got •••• and ••••',
    ],
    ['empty', 'got nothing', '', 'got nothing'],
  ])('%s', (_, text, value, expected) => {
    expect(words(text, value)).toBe(expected)
  })
})
