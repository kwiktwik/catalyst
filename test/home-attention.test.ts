import { env } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { addMessages, type Problem, statusOf } from './home'
import { drain, track } from './ingest'
import {
  createRuleOk,
  newWebhookSetup,
  patchRule,
  type RuleBody,
  removeChannel,
  type Setup,
} from './rules'

/** KWIK-2170 4.7: each thing "Needs attention" covers, and what is next to it but fine. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const dayMs = 24 * 60 * 60 * 1000

/** A live rule whose event arrived just now, so nothing needs attention. */
async function liveRule(setup: Setup, body: Partial<RuleBody> = {}) {
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
    ...body,
  })
  await track(setup, { event: rule.event_name, user_id: 'u_1' })
  await drain(setup)
  return rule
}

async function problems(setup: Setup): Promise<Problem[]> {
  return (await statusOf(setup)).problems
}

async function seen(setup: Setup, name: string, at: number) {
  await env.DB.prepare(
    'UPDATE event_names SET last_seen_at = ? WHERE product_id = ? AND name = ?',
  )
    .bind(at, setup.productId, name)
    .run()
}

it('4.7: a channel in error, with the live rules it stops and Reconnect', async () => {
  const setup = await newWebhookSetup()
  await liveRule(setup)
  expect(await problems(setup)).toEqual([])
  await env.DB.prepare(
    "UPDATE channels SET status = 'error', status_reason = 'token expired' WHERE id = ?",
  )
    .bind(setup.channelId)
    .run()
  const [problem, ...rest] = await problems(setup)
  expect(rest).toEqual([])
  expect(problem).toMatchObject({
    code: 'channel_error',
    action: { label: 'Reconnect', path: `channels/${setup.channelId}/edit` },
  })
  expect(problem?.text).toContain('token expired')
  expect(problem?.text).toContain('"Welcome" cannot send.')
})

it('4.7: a live rule whose channel was removed; one that is off is fine', async () => {
  const setup = await newWebhookSetup()
  const rule = await liveRule(setup)
  await removeChannel(setup, setup.channelId)
  expect(await problems(setup)).toMatchObject([
    {
      code: 'rule_channel_removed',
      id: rule.id,
      action: { label: 'Choose channel', path: `rules/${rule.id}` },
    },
  ])
  await patchRule(setup, rule.id, { enabled: false })
  expect(await problems(setup)).toEqual([])
})

it('4.7: a live rule whose event has not arrived for 7 days', async () => {
  const setup = await newWebhookSetup()
  const rule = await liveRule(setup)
  await seen(setup, 'signed_up', Date.now() - 6.9 * dayMs)
  expect(await problems(setup)).toEqual([])
  await seen(setup, 'signed_up', Date.now() - 7.1 * dayMs)
  const [problem] = await problems(setup)
  expect(problem).toMatchObject({ code: 'event_silent', id: rule.id })
  expect(problem?.text).toContain('7 days ago')
})

it('4.7: an event that never arrived counts from the rule being turned on, and a sample is no arrival', async () => {
  const setup = await newWebhookSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { text: 'Hi' },
  })
  await env.DB.prepare(
    `INSERT INTO event_names (product_id, name, first_seen_at, last_seen_at, sample)
     VALUES (?1, 'signed_up', ?2, ?2, 1)`,
  )
    .bind(setup.productId, Date.now())
    .run()
  expect(await problems(setup)).toEqual([])
  await env.DB.prepare('UPDATE rules SET updated_at = ? WHERE id = ?')
    .bind(Date.now() - 8 * dayMs, rule.id)
    .run()
  const [problem] = await problems(setup)
  expect(problem?.code).toBe('event_silent')
  expect(problem?.text).toContain('has never arrived')
})

it.each([
  // [messages sent, skipped for one reason, is it told]
  [17, 3, true],
  [18, 2, false],
  [16, 3, false],
])(
  '4.7: %i sent and %i skipped for one reason in 24 hours: %s',
  async (sent, skipped, told) => {
    const setup = await newWebhookSetup()
    const rule = await liveRule(setup)
    const of = { ruleId: rule.id, channelId: setup.channelId }
    await addMessages(setup, { ...of, status: 'sent' }, sent)
    await addMessages(
      setup,
      {
        ...of,
        status: 'skipped',
        reason: 'missing_variable',
        detail: 'user.traits.first_name',
      },
      skipped,
    )
    const found = await problems(setup)
    expect(found).toHaveLength(told ? 1 : 0)
    if (!told) return
    expect(found[0]).toMatchObject({
      code: 'messages_stopped',
      action: { path: `rules/${rule.id}` },
    })
    expect(found[0]?.text).toContain('"Welcome": 3 of 20 messages were skipped')
    expect(found[0]?.text).toContain('{{ user.traits.first_name }}')
  },
)

it('4.7: two reasons under 10% each, older messages and the "unless" event are not told', async () => {
  const setup = await newWebhookSetup()
  const rule = await liveRule(setup)
  const of = { ruleId: rule.id, channelId: setup.channelId }
  await addMessages(setup, { ...of, status: 'sent' }, 26)
  await addMessages(
    setup,
    { ...of, status: 'skipped', reason: 'no_address', detail: 'phone' },
    2,
  )
  await addMessages(
    setup,
    { ...of, status: 'failed', reason: 'invalid_address' },
    2,
  )
  await addMessages(
    setup,
    { ...of, status: 'skipped', reason: 'unless_event_happened' },
    30,
  )
  await addMessages(
    setup,
    {
      ...of,
      status: 'failed',
      reason: 'provider_rejected',
      minutesAgo: 25 * 60,
    },
    30,
  )
  expect(await problems(setup)).toEqual([])
})

it('4.7: a rule that waits for days is judged by when its messages ended', async () => {
  const setup = await newWebhookSetup()
  const rule = await liveRule(setup, { wait_seconds: 3 * 86_400 })
  await addMessages(
    setup,
    {
      ruleId: rule.id,
      channelId: setup.channelId,
      status: 'failed',
      reason: 'provider_unavailable',
      madeMinutesAgo: 3 * 24 * 60 + 60,
    },
    20,
  )
  expect(await problems(setup)).toMatchObject([
    {
      code: 'messages_stopped',
      action: { path: `channels/${setup.channelId}/edit` },
    },
  ])
})

it('4.7: small rules with the same trouble are told together, a busy rule does not hide a small one', async () => {
  const setup = await newWebhookSetup()
  const busy = await liveRule(setup, { name: 'Busy' })
  const small = await liveRule(setup, { name: 'Small', event_name: 'paid' })
  const failed = {
    channelId: setup.channelId,
    status: 'failed',
    reason: 'invalid_address',
  } as const
  await addMessages(
    setup,
    { ruleId: busy.id, channelId: setup.channelId, status: 'sent' },
    300,
  )
  await addMessages(setup, { ...failed, ruleId: small.id }, 20)
  expect(await problems(setup)).toMatchObject([
    { text: expect.stringContaining('"Small": 20 of 20 messages failed') },
  ])

  const other = await newWebhookSetup()
  for (const name of ['One', 'Two']) {
    const rule = await liveRule(other, { name })
    await addMessages(
      other,
      { ...failed, channelId: other.channelId, ruleId: rule.id },
      10,
    )
  }
  const found = await problems(other)
  expect(found).toHaveLength(1)
  expect(found[0]?.text).toMatch(/^20 of 20 messages failed/)
})
