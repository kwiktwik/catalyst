import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import { createRuleOk, drainAll, drainEvents, patchRule } from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  linkOf,
  newEmailSetup,
  pathOf,
  payloadOf,
  postForm,
  suppressionRows,
} from './unsubscribe'
import {
  clearDeliveries,
  dispatchAt,
  minute,
  onlyDelivery,
  receivedAt,
  tickAndDrain,
  trackOk,
} from './waits'

/** KWIK-1732 T3 (R3), T5 (R5), T10 and T11: the link itself, `/u/<token>`. */

beforeEach(clearDeliveries)

afterEach(() => {
  vi.unstubAllGlobals()
})

const message = { subject: 'Hello', html: '<p>Hello</p>' }

/** Sends `u_1` one email from a new rule and returns the path of its link. */
async function receivedLink(setup: EmailSetup): Promise<string> {
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message,
  })
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  await drainAll(setup)
  return pathOf(linkOf(emailsSent(setup.provider).at(-1)))
}

/** The same text with the character at `index` replaced by another base64url character. */
function changedAt(text: string, index: number): string {
  const next = text[index] === 'A' ? 'B' : 'A'
  return text.slice(0, index) + next + text.slice(index + 1)
}

it('T3: POST with List-Unsubscribe=One-Click answers 200 and stores the row', async () => {
  const setup = await newEmailSetup()
  const path = await receivedLink(setup)
  const before = Date.now()
  const response = await postForm(path, 'List-Unsubscribe=One-Click')
  expect(response.status).toBe(200)
  const rows = await suppressionRows(setup.productId)
  expect(rows).toEqual([
    {
      product_id: setup.productId,
      medium: 'email',
      user_id: 'u_1',
      source: 'link',
      created_at: expect.any(Number),
      reach: 'marketing',
      // Only a person's page chooses.
      chosen_at: null,
    },
  ])
  expect(rows[0]?.created_at).toBeGreaterThanOrEqual(before)
})

it('T5: a token with its last character or one payload character changed answers 404 and stores nothing', async () => {
  const setup = await newEmailSetup()
  const path = await receivedLink(setup)
  const payloadStart = '/u/'.length
  const changed = {
    'last character': changedAt(path, path.length - 1),
    'payload, first character': changedAt(path, payloadStart),
    'payload, middle character': changedAt(
      path,
      payloadStart + Math.floor((path.indexOf('.') - payloadStart) / 2),
    ),
    'payload, last character': changedAt(path, path.indexOf('.') - 1),
  }
  for (const [name, bad] of Object.entries(changed)) {
    expect(bad, name).not.toBe(path)
    expect((await call('GET', bad)).status, `GET ${name}`).toBe(404)
    expect((await postForm(bad)).status, `POST ${name}`).toBe(404)
    expect(await suppressionRows(setup.productId), name).toEqual([])
  }

  // The unchanged token works, and a changed one cannot take the row away again.
  expect((await postForm(path)).status).toBe(200)
  for (const [name, bad] of Object.entries(changed)) {
    const response = await postForm(`${bad}/resubscribe`)
    expect(response.status, `resubscribe ${name}`).toBe(404)
  }
  expect(await suppressionRows(setup.productId)).toHaveLength(1)
})

it('T5: a token for product A stores a row for product A only, and its signature does not fit product B', async () => {
  const a = await newEmailSetup()
  const pathA = await receivedLink(a)
  const b = await newEmailSetup()
  const pathB = await receivedLink(b)
  const [payloadB] = pathB.split('.')
  const [, signatureA] = pathA.split('.')
  expect((await postForm(`${payloadB}.${signatureA}`)).status).toBe(404)
  expect(await suppressionRows(b.productId)).toEqual([])

  expect((await postForm(pathA)).status).toBe(200)
  expect(await suppressionRows(a.productId)).toMatchObject([
    { medium: 'email', user_id: 'u_1' },
  ])
  expect(await suppressionRows(b.productId)).toEqual([])
})

it('T10: ten GETs and ten HEADs, as a mail scanner makes them, unsubscribe nobody', async () => {
  const setup = await newEmailSetup()
  const path = await receivedLink(setup)
  for (const method of ['GET', 'HEAD']) {
    for (let i = 0; i < 10; i += 1) {
      expect((await call(method, path)).status).toBe(200)
    }
    expect(await suppressionRows(setup.productId), method).toEqual([])
  }
})

it('T11: a delivery whose rule was edited between its two sends carries the same link, and it works', async () => {
  const setup = await newEmailSetup()
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message,
  })
  await identifyOk(setup, 'u_1', { email: 'asha@example.com' })
  const eventId = await trackOk(setup, { event: 'signed_up', user_id: 'u_1' })
  const published = (await drainEvents(setup)) as Array<{ id: string }>
  const now = await receivedAt(setup.productId, eventId)

  // The first send fails, so the same delivery is sent again a minute later.
  setup.provider.on('/emails', { status: 500 })
  await dispatchAt(
    setup,
    published.map((m) => m.id),
    now,
  )
  expect((await onlyDelivery(setup.productId)).status).toBe('scheduled')
  const edited = await patchRule(setup, rule.id, {
    message: {
      subject: 'New subject',
      html: '<p>New text <a href="{{ unsubscribe_url }}">stop</a></p>',
    },
  })
  expect(edited.status).toBe(200)
  setup.provider.on('/emails', { status: 200, body: { id: 'resend_2' } })
  expect(await tickAndDrain(setup, now + minute)).toHaveLength(1)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 2,
  })

  const [first, second, ...rest] = emailsSent(setup.provider)
  expect(rest).toEqual([])
  expect(first?.json?.subject).toBe('Hello')
  expect(second?.json?.subject).toBe('New subject')
  const link = linkOf(second)
  expect(link).toBe(linkOf(first))
  expect(payloadOf(link)).toEqual([setup.productId, 'email', 'u_1'])
  expect(second?.json?.html).toBe(`<p>New text <a href="${link}">stop</a></p>`)

  expect((await postForm(pathOf(link))).status).toBe(200)
  expect(await suppressionRows(setup.productId)).toMatchObject([
    { medium: 'email', user_id: 'u_1', source: 'link' },
  ])
})
