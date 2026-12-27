import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  applyReceipts,
  type ReceiptsMessage,
} from '../src/worker/pipeline/receipts'
import { call } from './api'
import { clearRuns, liveFlow, pump, tickPump, turnOff } from './flows'
import { callback, change, newWhatsApp, seconds, type WhatsApp } from './graph'
import {
  createRuleOk,
  drainAll,
  patchRule,
  rulesPath,
  type Setup,
} from './rules'
import { identifyOk, v1 } from './unsubscribe'
import { hour, onlyDelivery, tickAndDrain, trackOk } from './waits'

/** "Not now for this person" (docs/RULES.md): Meta's 131049 and the slow ladder of one message. */

beforeEach(clearRuns)

afterEach(() => {
  vi.unstubAllGlobals()
})

const words = 'This message was not delivered to maintain healthy engagement.'
const ladder = [3, 6, 12, 24, 72]
const message = {
  template_name: 'order_shipped',
  language: 'en_US',
  body_params: ['a', 'b'],
}

/** Meta takes the message, and says 131049 about it `at` that time. */
async function refuseLater(setup: WhatsApp, at: number, code = 131049) {
  const response = await callback(
    setup,
    change({
      statuses: [
        {
          id: `wamid.${setup.graph.sends.length}`,
          status: 'failed',
          timestamp: seconds(at),
          errors: [{ code, message: words }],
        },
      ],
    }),
  )
  expect(response.status).toBe(200)
  for (const body of setup.sends.take()) {
    await applyReceipts(setup.env, body as ReceiptsMessage, at)
  }
}

/** A rule with the ladder and its first try, taken by Meta at the time answered. */
async function ruleTried(retry_hours: number[] | null = ladder) {
  const setup = await newWhatsApp()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message,
    retry_hours,
  } as Parameters<typeof createRuleOk>[1])
  await identifyOk(setup, 'u_1', { phone: '+91 98000 00000' })
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  const { sent_at } = await onlyDelivery(setup.productId)
  expect(sent_at).not.toBeNull()
  return { setup, rule, first: sent_at as number }
}

/** A flow with that message, and its first try. */
async function flowTried() {
  const whatsApp = await newWhatsApp()
  const setup = {
    ...whatsApp,
    env: { ...whatsApp.env, PREVIEW_FEATURES: 'flows' },
  } as WhatsApp & Setup
  const flow = await liveFlow(setup, {
    trigger: { event: 'cart_abandoned' },
    exit_events: ['order_paid'],
    steps: [
      {
        id: 's1',
        type: 'message',
        channel_id: setup.channelId,
        message,
        retry_hours: ladder,
      },
    ],
  })
  await identifyOk(setup, 'u_1', { phone: '+91 98000 00000' })
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pump(setup)
  const { sent_at } = await onlyDelivery(setup.productId)
  expect(sent_at).not.toBeNull()
  return { setup, flow, first: sent_at as number }
}

it('tries again 3, 6, 12, 24 and 72 hours after the first try, then fails with the words of the provider', async () => {
  const { setup, first } = await ruleTried()
  let at = first
  for (const [index, hours] of ladder.entries()) {
    await refuseLater(setup, at + 20_000)
    const due = first + hours * hour
    expect(await onlyDelivery(setup.productId)).toMatchObject({
      status: 'scheduled',
      reason: null,
      last_error: words,
      due_at: due,
      sent_at: null,
      attempts: 0,
      not_now: index + 1,
    })
    expect(await tickAndDrain(setup, due - 1)).toEqual([])
    // The cron is never on the second.
    at = due + 30_000
    expect(await tickAndDrain(setup, at)).toHaveLength(1)
    expect(setup.graph.sends).toHaveLength(index + 2)
    expect(await onlyDelivery(setup.productId)).toMatchObject({
      status: 'sent',
      sent_at: at,
      provider_message_id: `wamid.${index + 2}`,
    })
  }
  await refuseLater(setup, at + 20_000)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'failed',
    reason: words,
  })
})

it('does the same when the provider says it at once, and an outage on the way has its own quick retries', async () => {
  const { setup, first } = await ruleTried([3, 6])
  await refuseLater(setup, first + 1000)
  setup.graph.sendErrors['/messages'] = {
    status: 503,
    code: 131016,
    message: 'Service unavailable',
  }
  const second = first + 3 * hour
  await tickAndDrain(setup, second)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'scheduled',
    attempts: 1,
    due_at: second + 60_000,
  })
  setup.graph.sendErrors['/messages'] = {
    status: 400,
    code: 131049,
    message: words,
  }
  await tickAndDrain(setup, second + 60_000)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'scheduled',
    attempts: 0,
    due_at: first + 6 * hour,
  })
  await tickAndDrain(setup, first + 6 * hour)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'failed',
    reason: words,
  })
})

it('does not make up for an hour that has passed, and ignores a receipt that comes twice', async () => {
  const { setup, first } = await ruleTried()
  await refuseLater(setup, first + 7 * hour)
  const waiting = await onlyDelivery(setup.productId)
  expect(waiting).toMatchObject({
    status: 'scheduled',
    due_at: first + 12 * hour,
  })
  await refuseLater(setup, first + 8 * hour)
  expect(await onlyDelivery(setup.productId)).toEqual(waiting)
})

it.each([
  ['without a ladder', null, 131049],
  ['with one, for another refusal', ladder, 131026],
])('fails at once: %s', async (_, hours, code) => {
  const { setup, first } = await ruleTried(hours)
  await refuseLater(setup, first + 1000, code)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'failed',
    reason: words,
  })
})

it('an exit event stops the next try, also after the flow came to its end', async () => {
  const { setup, first } = await flowTried()
  await refuseLater(setup, first + 1000)
  await tickPump(setup, first + 3 * hour)
  await refuseLater(setup, first + 3 * hour + 1000)
  expect(setup.graph.sends).toHaveLength(2)
  await trackOk(setup, {
    event: 'order_paid',
    user_id: 'u_1',
    occurred_at: new Date(Date.now()).toISOString(),
  })
  await pump(setup)
  await tickPump(setup, first + 6 * hour)
  expect(setup.graph.sends).toHaveLength(2)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'skipped',
    reason: 'exit_event_happened',
  })
})

it.each([
  ['the person', { user_id: 'u_1' }],
  ['the address', { addresses: ['919800000000'] }],
])('an unsubscribe of %s stops the next try', async (_, who) => {
  const { setup, first } = await flowTried()
  await refuseLater(setup, first + 1000)
  const answer = await v1(setup, 'unsubscribe', { medium: 'whatsapp', ...who })
  expect(answer.status).toBe(200)
  await tickPump(setup, first + 3 * hour)
  expect(setup.graph.sends).toHaveLength(1)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'skipped',
    reason: 'unsubscribed',
  })
})

it('a flow still sends the try at 72 hours, and holds itself open for it', async () => {
  const { setup, flow, first } = await flowTried()
  await refuseLater(setup, first + 25 * hour)
  expect((await turnOff(setup, flow.id, 'finish')).status).toBe('finishing')
  await tickPump(setup, first + 72 * hour)
  expect(setup.graph.sends).toHaveLength(2)
  expect((await onlyDelivery(setup.productId)).status).toBe('sent')
})

it('stopping the flow ends the tries that wait, and starts no new one', async () => {
  const waiting = await flowTried()
  await refuseLater(waiting.setup, waiting.first + 1000)
  const off = await turnOff(waiting.setup, waiting.flow.id, 'stop')
  expect(off.status).toBe('off')
  expect(await onlyDelivery(waiting.setup.productId)).toMatchObject({
    status: 'skipped',
    reason: 'flow_off',
  })

  const sent = await flowTried()
  await turnOff(sent.setup, sent.flow.id, 'stop')
  await refuseLater(sent.setup, sent.first + 1000)
  expect((await onlyDelivery(sent.setup.productId)).status).toBe('failed')
})

it('keeps a ladder of 1 to 72 hours that goes up, on a rule and on a step', async () => {
  const { setup, rule } = await ruleTried(null)
  for (const retry_hours of [
    [0],
    [73],
    [1.5],
    [6, 3],
    [3, 3],
    'soon',
    Array.from({ length: 11 }, (_, i) => i + 1),
  ]) {
    const response = await patchRule(setup, rule.id, {
      retry_hours,
    } as never)
    expect(response.status, String(retry_hours)).toBe(400)
  }
  const saved = await patchRule(setup, rule.id, {
    retry_hours: ladder,
  } as never)
  expect(saved.status).toBe(200)
  const read = await call('GET', rulesPath(setup.productId), {
    session: setup.session,
  })
  expect(await read.json()).toMatchObject({ rules: [{ retry_hours: ladder }] })
  const { results } = await env.DB.prepare(
    `SELECT details FROM changes WHERE product_id = ? AND action = 'edited'`,
  )
    .bind(setup.productId)
    .all<{ details: string }>()
  expect(results.map((row) => JSON.parse(row.details).fields)).toEqual([
    ['retry_hours'],
  ])
})
