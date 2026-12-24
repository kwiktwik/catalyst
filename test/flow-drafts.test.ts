import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { limits } from '../src/worker/limits'
import { call } from './api'
import {
  checkOk,
  createFlowOk,
  end,
  type FlowJson,
  flowCall,
  type Owner,
  problemsOf,
  wait,
} from './flows'
import { newWhatsApp } from './graph'
import { insertRow } from './retention'
import { newWebhookSetup, removeChannel } from './rules'

/** KWIK-2174 8.1 and 8.2: what a draft may hold, the full check, and the session API behind its var. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const day = 24 * 60 * 60

function cartReminder(channelId: string) {
  const message = (id: string) => ({
    id,
    type: 'message',
    channel_id: channelId,
    message: { text: 'Still thinking?' },
  })
  return {
    trigger: {
      event: 'cart_abandoned',
      conditions: [{ path: 'properties.cart_value', op: 'gte', value: 500 }],
    },
    entry: 'once_at_a_time',
    exit_events: ['order_paid'],
    steps: [
      wait('s1', 3600),
      message('s2'),
      wait('s3', day),
      {
        id: 's4',
        type: 'condition',
        all: [{ event: 'app_opened', op: 'not_happened' }],
        yes: [message('s5')],
        no: [end('s6')],
      },
    ],
  }
}

/** A whole flow around these steps. */
function around(steps: unknown[], more: object = {}) {
  return { trigger: { event: 'signed_up' }, steps, ...more }
}

function condition(
  id: string,
  yes: unknown[] = [],
  no: unknown[] = [],
  all: unknown[] = [{ path: 'traits.plan', op: 'exists' }],
) {
  return { id, type: 'condition', all, yes, no }
}

async function errorOf(response: Response) {
  const { error } = (await response.json()) as {
    error: { code: string; message: string; step_id?: string }
  }
  return { status: response.status, ...error }
}

it('8.2: every flow route answers 404 with the var empty, and then stores nothing', async () => {
  const setup = await newWebhookSetup()
  const flow = await createFlowOk(setup, cartReminder(setup.channelId))
  const base = `/api/products/${setup.productId}/flows`
  const before = await env.DB.prepare('SELECT * FROM flows').all()
  // `env` holds the vars of wrangler.jsonc.
  expect(env.PREVIEW_FEATURES).toBe('')
  for (const PREVIEW_FEATURES of ['', undefined, 'flow, other']) {
    for (const [method, path, body] of [
      ['GET', base],
      ['POST', base, { name: 'Other' }],
      ['GET', `${base}/${flow.id}`],
      ['PATCH', `${base}/${flow.id}`, { name: 'Other' }],
      ['GET', `${base}/${flow.id}/check`],
      ['POST', `${base}/${flow.id}/test`, { event_id: 'e1' }],
      [
        'POST',
        `${base}/${flow.id}/send`,
        { event_id: 'e1', trait: 'phone', to: '1' },
      ],
      ['POST', `${base}/${flow.id}/publish`, {}],
      ['POST', `${base}/${flow.id}/turn-off`, {}],
      ['DELETE', `${base}/${flow.id}`],
    ] as const) {
      const response = await call(method, path, {
        session: setup.session,
        env: { ...env, PREVIEW_FEATURES },
        body,
      })
      expect([path, response.status]).toEqual([path, 404])
      expect(await response.json()).toEqual({
        error: { code: 'not_found', message: 'No route matches this path.' },
      })
    }
  }
  expect((await env.DB.prepare('SELECT * FROM flows').all()).results).toEqual(
    before.results,
  )
  // The product's other routes are not behind the var.
  const rules = await call('GET', `/api/products/${setup.productId}/rules`, {
    session: setup.session,
  })
  expect(rules.status).toBe(200)
})

it('8.2: a flow is created, listed, edited and deleted, and an older revision is refused', async () => {
  const setup = await newWebhookSetup()
  const draft = cartReminder(setup.channelId)
  const flow = await createFlowOk(setup, draft)
  expect(flow).toMatchObject({ status: 'draft', revision: 1, draft })
  expect(await checkOk(setup, flow.id)).toEqual({
    problems: [],
    warnings: [],
    revision: 1,
  })

  const list = await flowCall(setup, 'GET')
  const { flows } = (await list.json()) as { flows: object[] }
  expect(flows).toMatchObject([
    { id: flow.id, name: 'Cart reminder', trigger_event: 'cart_abandoned' },
  ])
  expect(flows[0]).not.toHaveProperty('draft')

  const patch = (body: object) => flowCall(setup, 'PATCH', `/${flow.id}`, body)
  const shorter = { ...draft, steps: draft.steps.slice(0, 2) }
  const saved = await patch({ draft: shorter, revision: 1 })
  expect(await saved.json()).toMatchObject({
    flow: { name: 'Cart reminder', draft: shorter, revision: 2 },
  })
  // The same again is no edit.
  expect(await (await patch({ draft: shorter })).json()).toMatchObject({
    flow: { revision: 2 },
  })
  for (const response of [
    await patch({ name: 'Mine', revision: 1 }),
    await flowCall(setup, 'DELETE', `/${flow.id}?revision=1`),
  ]) {
    expect(await errorOf(response)).toMatchObject({
      status: 409,
      code: 'changed',
      revision: 2,
    })
  }
  expect((await patch({ name: ' ' })).status).toBe(400)

  const gone = await flowCall(setup, 'DELETE', `/${flow.id}?revision=2`)
  expect(gone.status).toBe(200)
  expect((await flowCall(setup, 'GET', `/${flow.id}`)).status).toBe(404)
  expect(await (await flowCall(setup, 'GET')).json()).toEqual({ flows: [] })
})

it('8.2: another account cannot reach a flow', async () => {
  const mine = await newWebhookSetup()
  const other = await newWebhookSetup()
  const flow = await createFlowOk(mine)
  for (const owner of [
    { session: other.session, productId: mine.productId },
    other,
  ]) {
    for (const [method, path, body] of [
      ['GET', ''],
      ['PATCH', '', { name: 'Theirs' }],
      ['GET', '/check'],
      ['POST', '/test', { event_id: 'e1' }],
      ['DELETE', ''],
    ] as const) {
      const answer = await flowCall(owner, method, `/${flow.id}${path}`, body)
      expect(answer.status).toBe(404)
    }
  }
})

it('8.1: a product holds 50 flows, also when two are saved at once', async () => {
  const setup = await newWebhookSetup()
  for (let i = 0; i < 49; i++) {
    await insertRow('flows', {
      id: `flow_${setup.productId}_${i}`,
      product_id: setup.productId,
      name: 'Seeded',
      status: 'draft',
      draft: '{}',
      created_at: i,
      updated_at: i,
    })
  }
  const answers = await Promise.all(
    [1, 2].map(() => flowCall(setup, 'POST', '', { name: 'One more' })),
  )
  expect(answers.map(({ status }) => status).sort()).toEqual([201, 409])
  const refused = answers.find(({ status }) => status === 409) as Response
  expect(await errorOf(refused)).toMatchObject({ code: 'flow_limit' })
  // A deleted one makes room.
  await flowCall(setup, 'DELETE', `/flow_${setup.productId}_0`)
  await createFlowOk(setup)
})

it('8.1: a draft with gaps is saved, and the check names each of them at once', async () => {
  const setup = await newWebhookSetup()
  const empty = await createFlowOk(setup)
  expect(empty.draft).toEqual({
    trigger: { event: '', conditions: [] },
    entry: 'once_at_a_time',
    exit_events: [],
    steps: [],
  })
  const fields = async (draft: unknown) =>
    (await problemsOf(setup, draft)).map((p) => [p.step_id, p.field])
  expect(await fields({})).toEqual([
    [null, 'trigger.event'],
    [null, 'steps'],
  ])
  expect(
    await fields({
      trigger: { conditions: [{}] },
      exit_events: [''],
      steps: [
        { id: 'w', type: 'wait' },
        { id: 'm', type: 'message' },
        condition(
          'c',
          [
            {
              id: 'inner',
              type: 'message',
              channel_id: setup.channelId,
              message: { text: 'Hi {{ user.' },
            },
          ],
          [condition('c2', [], [], [])],
          [{ path: 'plan', op: 'gte', value: 'x' }, { event: '' }],
        ),
      ],
    }),
  ).toEqual([
    [null, 'trigger.event'],
    // The path and the comparison are both missing.
    [null, 'trigger.conditions.0'],
    [null, 'trigger.conditions.0'],
    ['w', 'seconds'],
    ['m', 'channel_id'],
    ['c', 'all.0'],
    ['c', 'all.0'],
    ['c', 'all.1'],
    ['c', 'all.1'],
    ['inner', 'message.text'],
    ['c2', 'all'],
    [null, 'exit_events.0'],
  ])
})

it('8.1: a repeated step id is refused, wherever it is, and nothing is saved', async () => {
  const setup = await newWebhookSetup()
  const flow = await createFlowOk(setup, around([wait('s1')]))
  for (const steps of [
    [wait('s1'), end('s1')],
    [wait('s1'), condition('c', [], [condition('c2', [end('s1')])])],
    [condition('c', [wait('s1')], [wait('s1')])],
  ]) {
    const answer = await flowCall(setup, 'PATCH', `/${flow.id}`, {
      draft: around(steps),
    })
    expect(await errorOf(answer)).toMatchObject({
      status: 400,
      code: 'repeated_step_id',
      step_id: 's1',
    })
  }
  const stored = await flowCall(setup, 'GET', `/${flow.id}`)
  const now = (await stored.json()) as { flow: FlowJson }
  expect(now.flow).toMatchObject({ revision: 1, draft: flow.draft })
})

it('8.1: a draft that is not one is refused with the step it is about', async () => {
  const setup = await newWebhookSetup()
  /** `levels` conditions, each inside the one before. */
  const nested = (levels: number): unknown =>
    condition(`c${levels}`, levels > 1 ? [nested(levels - 1)] : [])
  const cases: [unknown, string | undefined][] = [
    ['text', undefined],
    [[], undefined],
    [{ trigger: 'signed_up' }, undefined],
    [{ entry: 'twice' }, undefined],
    [{ exit_events: 'order_paid' }, undefined],
    [{ steps: {} }, undefined],
    [{ steps: ['wait'] }, undefined],
    [{ steps: [{ type: 'end' }] }, undefined],
    [{ steps: [end('no spaces')] }, undefined],
    [{ steps: [end('x'.repeat(limits.stepId.max + 1))] }, undefined],
    [{ steps: [nested(limits.stepsPerFlow + 1)] }, undefined],
    [{ steps: [{ id: 'a', type: 'jump' }] }, 'a'],
    [{ steps: [{ id: 'a', type: 'wait', seconds: '60' }] }, 'a'],
    [{ steps: [{ id: 'a', type: 'message', message: { text: 1 } }] }, 'a'],
    [{ steps: [condition('a', [], [], [{ path: {} }])] }, 'a'],
    [{ steps: [condition('a', [], [], [{ value: {} }])] }, 'a'],
    [
      around([
        {
          id: 'a',
          type: 'message',
          message: { text: 'x'.repeat(limits.flowDraftBytes) },
        },
      ]),
      undefined,
    ],
  ]
  for (const [draft, step] of cases) {
    const answer = await flowCall(setup, 'POST', '', { name: 'Bad', draft })
    const error = await errorOf(answer)
    expect([error.status, error.code, error.step_id]).toEqual([
      400,
      'invalid_draft',
      step,
    ])
  }
  expect(await (await flowCall(setup, 'GET')).json()).toEqual({ flows: [] })
})

const manyWaits = (count: number) =>
  Array.from({ length: count }, (_, i) => wait(`w${i + 1}`))

const inEachOther = (levels: number, level = 1): unknown =>
  condition(
    `level${level}`,
    level < levels ? [inEachOther(levels, level + 1)] : [],
  )

it.each<[string, () => unknown, unknown]>([
  [
    '20 steps, the ones in conditions counted',
    () => around([...manyWaits(18), condition('c', [end('e')])]),
    around([...manyWaits(18), condition('c', [end('e')], [end('over')])]),
  ],
  [
    '3 levels of conditions',
    () => around([inEachOther(3)]),
    around([inEachOther(5)]),
  ],
  [
    '5 exit events',
    () => around([end('e')], { exit_events: ['a', 'b', 'c', 'd', 'e'] }),
    around([end('e')], { exit_events: ['a', 'b', 'c', 'd', 'e', 'f'] }),
  ],
  [
    'an exit event once',
    () => around([end('e')], { exit_events: ['a', 'b'] }),
    around([end('e')], { exit_events: ['a', 'b', 'a'] }),
  ],
  [
    '10 conditions in one place',
    () =>
      around([
        condition('c', [], [], Array(10).fill({ event: 'a', op: 'happened' })),
      ]),
    around([
      condition('c', [], [], Array(11).fill({ event: 'a', op: 'happened' })),
    ]),
  ],
  [
    'event names of 100 characters',
    () => ({ trigger: { event: 'x'.repeat(100) }, steps: [end('e')] }),
    { trigger: { event: 'x'.repeat(101) }, steps: [end('e')] },
  ],
  [
    'one wait of 30 days',
    () => around([wait('w', 30 * day)]),
    around([wait('w', 30 * day + 1)]),
  ],
  [
    '30 days on one path',
    // 29 days on "yes" and 30 on "no", which ends there: neither passes 30.
    () =>
      around([
        wait('a', 20 * day),
        condition(
          'c',
          [wait('b', 9 * day)],
          [wait('n', 10 * day), end('stop')],
        ),
        wait('d', day),
      ]),
    around([
      wait('a', 20 * day),
      condition('c', [wait('b', 9 * day)], [wait('n', 10 * day)]),
      wait('d', day),
    ]),
  ],
  [
    'a wait in whole seconds',
    () => around([wait('w', 1)]),
    around([wait('w', 1.5)]),
  ],
])(
  '8.1: the check allows %s, and names one problem past it',
  async (what, allowed, over) => {
    const setup = await newWebhookSetup()
    expect(await problemsOf(setup, allowed())).toEqual([])
    const expected: Record<string, [string | null, string]> = {
      '20 steps, the ones in conditions counted': ['over', 'steps'],
      '3 levels of conditions': ['level4', 'steps'],
      '5 exit events': [null, 'exit_events'],
      'an exit event once': [null, 'exit_events.2'],
      '10 conditions in one place': ['c', 'all'],
      'event names of 100 characters': [null, 'trigger.event'],
      'one wait of 30 days': ['w', 'seconds'],
      '30 days on one path': ['d', 'seconds'],
      'a wait in whole seconds': ['w', 'seconds'],
    }
    const problems = await problemsOf(setup, over)
    expect(problems.map((p) => [p.step_id, p.field])).toEqual([expected[what]])
  },
)

it('8.1: the check finds a channel that was removed or belongs to another product', async () => {
  const other = await newWebhookSetup()
  const setup = await newWebhookSetup()
  const flow = await createFlowOk(setup, cartReminder(setup.channelId))
  await removeChannel(setup, setup.channelId)
  const { problems } = await checkOk(setup, flow.id)
  const channelSteps = [
    ['s2', 'channel_id'],
    ['s5', 'channel_id'],
  ]
  expect(problems.map((p) => [p.step_id, p.field])).toEqual(channelSteps)
  const theirs = await problemsOf(setup, cartReminder(other.channelId))
  expect(theirs.map((p) => [p.step_id, p.field])).toEqual(channelSteps)
})

it("8.1: the check holds each message against the provider's template, and warns when it cannot", async () => {
  const setup = await newWhatsApp()
  const owner: Owner = setup
  const step = (id: string, template_name: string) => ({
    id,
    type: 'message',
    channel_id: setup.channelId,
    message: { template_name, language: 'en' },
  })
  const flow = await createFlowOk(
    owner,
    around([step('s1', 'nothing_like_it'), wait('w'), step('s2', 'nor_this')]),
  )
  const checked = await checkOk(owner, flow.id)
  expect(checked.warnings).toEqual([])
  expect(new Set(checked.problems.map((p) => p.step_id))).toEqual(
    new Set(['s1', 's2']),
  )
  expect(setup.graph.sends).toEqual([])

  setup.graph.listError = { status: 500, code: 2, message: 'down' }
  const unchecked = await checkOk(owner, flow.id)
  expect(unchecked.problems).toEqual([])
  expect(unchecked.warnings.map((w) => w.step_id)).toEqual(['s1', 's2'])

  // The builder's check after each save does not ask the provider at all.
  const quick = await flowCall(owner, 'GET', `/${flow.id}/check?templates=skip`)
  expect(await quick.json()).toMatchObject({ problems: [], warnings: [] })
})

it('8.2: a write leaves one row in the log, a check none', async () => {
  const setup = await newWebhookSetup()
  const flow = await createFlowOk(setup)
  await flowCall(setup, 'PATCH', `/${flow.id}`, {
    name: 'Welcome',
    draft: around([end('e')]),
  })
  await flowCall(setup, 'PATCH', `/${flow.id}`, { name: 'Welcome' })
  await checkOk(setup, flow.id)
  await flowCall(setup, 'DELETE', `/${flow.id}`)
  const { results } = await env.DB.prepare(
    `SELECT action, details FROM changes
     WHERE product_id = ?1 AND target_type = 'flow' AND target_id = ?2 ORDER BY rowid`,
  )
    .bind(setup.productId, flow.id)
    .all<{ action: string; details: string }>()
  expect(results.map((row) => [row.action, JSON.parse(row.details)])).toEqual([
    ['created', { name: 'Cart reminder' }],
    ['edited', { name: 'Welcome', fields: ['name', 'draft'] }],
    ['deleted', { name: 'Welcome' }],
  ])
})
