import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { call } from './api'
import {
  clearRuns,
  flowOf,
  liveFlow,
  message,
  newFlowSetup,
  pump,
  wait,
} from './flows'
import { readUser } from './ingest'
import { mcpFor } from './mcp'
import { asha, guest, mergeOk } from './merge'
import { insertRow, productRows } from './retention'
import type { Setup } from './rules'
import { identifyOk, v1 } from './unsubscribe'
import { trackOk } from './waits'

/** KWIK-2552: a merge on a person's page, and one an agent asks for (docs/MERGE.md). */

let setup: Setup

/** A guest and an account inside the same two flows, with traits and an unsubscribe. */
beforeEach(async () => {
  await clearRuns()
  setup = await newFlowSetup()
  const steps = [wait('w'), message('m', setup.channelId)]
  await liveFlow(setup, flowOf(steps), 'Cart')
  await liveFlow(setup, flowOf(steps, { entry: 'every_time' }), 'Every cart')
  await identifyOk(setup, guest, { first_name: 'Guest', city: 'Pune', plan: 1 })
  await identifyOk(setup, asha, { first_name: 'Asha', plan: 1 })
  for (const user_id of [guest, asha]) {
    await trackOk(setup, { event: 'cart_abandoned', user_id })
  }
  await pump(setup)
  const body = { user_id: guest, medium: 'email' }
  expect((await v1(setup, 'unsubscribe', body)).status).toBe(200)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const api = (method: string, path: string, body?: object) =>
  call(method, `/api/products/${setup.productId}${path}`, {
    session: setup.session,
    env: setup.env,
    body,
  })

const willMove = {
  from_user_id: guest,
  into_user_id: asha,
  traits: { added: ['city'], dropped: ['first_name'] },
  events: 1,
  messages: 0,
  waiting: 0,
  flows: { go_on: ['Every cart'], end: ['Cart'] },
  unsubscribed: [{ medium: 'email', reach: 'everything' }],
}

async function changes() {
  const response = await api('GET', '/changes')
  return ((await response.json()) as { changes: Record<string, unknown>[] })
    .changes
}

const ask = async () => {
  const mcp = await mcpFor(setup, 'build')
  const { json } = await mcp.tool('merge_people', {
    user_id: guest,
    into_user_id: asha,
  })
  expect(json.status).toBe('needs_approval')
  return { mcp, id: String(json.approval_id) }
}

it('the page of A says what will move, and then moves that', async () => {
  const path = `/users/${guest}/merge`
  const preview = await api('GET', `${path}?into_user_id=${asha}`)
  expect(await preview.json()).toEqual(willMove)
  // Looking changes nothing.
  expect(await readUser(setup, guest)).toMatchObject({ user_id: guest })

  await insertRow('message_event_urls', {
    product_id: setup.productId,
    url: 'https://app.example.com/events',
    secret: 'sealed',
    created_at: 1,
    updated_at: 1,
  })
  const merged = await api('POST', path, { into_user_id: asha })
  expect(await merged.json()).toEqual({
    user_id: asha,
    merged_user_id: guest,
    finished: true,
  })
  expect((await readUser(setup, asha)).profile?.traits).toEqual({
    first_name: 'Asha',
    plan: 1,
    city: 'Pune',
  })
  expect((await changes())[0]).toMatchObject({
    action: 'merged',
    target: 'user',
    user_id: asha,
    details: { merged_user_id: guest },
  })
  // The app hears that B is unsubscribed now.
  const { message_events } = await productRows(setup.productId)
  expect(
    message_events
      ?.filter((row) => String(row.type).includes('unsubscribed'))
      .map((row) => JSON.parse(String(row.body))),
  ).toMatchObject([{ source: 'dashboard', user_ids: [asha], medium: 'email' }])

  // Again is no second merge, on any screen.
  const again = await api('GET', `${path}?into_user_id=${asha}`)
  expect(again.status).toBe(409)
  expect(await again.json()).toMatchObject({
    error: { code: 'already_merged' },
  })
})

it('the app’s own call leaves no row in the log and hears nothing back', async () => {
  const before = (await changes()).length
  await mergeOk(setup)
  expect((await changes()).length).toBe(before)
  expect((await productRows(setup.productId)).message_events ?? []).toEqual([])
})

it('an agent asks, and nothing is merged until a person approved what the page shows', async () => {
  const { mcp, id } = await ask()
  expect(await readUser(setup, guest)).toMatchObject({ user_id: guest })
  const page = await api('GET', `/approvals/${id}`)
  expect(await page.json()).toMatchObject({
    approval: {
      status: 'pending',
      ask: `merge the person ${guest} into ${asha}`,
    },
    merge: { value: willMove, problem: null },
  })
  const approved = await api('POST', `/approvals/${id}/approve`)
  expect(approved.status, await approved.clone().text()).toBe(200)
  expect(
    (await mcp.tool('get_approval', { approval_id: id })).json,
  ).toMatchObject({ status: 'done' })
  expect((await changes())[0]).toMatchObject({
    action: 'merged',
    details: { merged_user_id: guest, asked_by: expect.any(String) },
  })
  // The old id finds the person.
  expect((await mcp.tool('get_person', { user_id: guest })).json).toMatchObject(
    {
      user_id: asha,
      merged_user_ids: [guest],
    },
  )
})

it('an agent is refused at once what cannot be merged', async () => {
  const mcp = await mcpFor(setup, 'build')
  const refused = async (user_id: string, into_user_id: string) =>
    (await mcp.tool('merge_people', { user_id, into_user_id })).json
  expect(await refused(guest, 'u_nobody')).toMatchObject({
    error: { code: 'not_found' },
  })
  expect(await refused(guest, guest)).toMatchObject({
    error: { code: 'invalid_into_user_id' },
  })
  await mergeOk(setup)
  expect(await refused(asha, guest)).toMatchObject({
    error: { code: 'merge_loop' },
  })
  expect((await productRows(setup.productId)).approvals ?? []).toEqual([])
})

it.each([
  ['the one that ends', guest, 'u_3'],
  ['the one that stays', asha, 'u_3'],
  ['somebody into the one that stays', 'u_3', asha],
])(
  'a request is no longer valid when %s was merged meanwhile',
  async (_, from, into) => {
    const { mcp, id } = await ask()
    await mergeOk(setup, from, into)
    const approved = await api('POST', `/approvals/${id}/approve`)
    expect(approved.status).toBe(409)
    expect(
      (await mcp.tool('get_approval', { approval_id: id })).json,
    ).toMatchObject({ status: 'changed' })
    const rows = await env.DB.prepare(
      'SELECT count(*) AS n FROM user_merges WHERE product_id = ?1',
    )
      .bind(setup.productId)
      .first<{ n: number }>()
    expect(rows?.n).toBe(1)
  },
)

it.each([guest, asha])(
  'deleting %s clears a request that names them',
  async (id) => {
    const { id: approvalId } = await ask()
    expect((await api('DELETE', `/users/${id}`)).status).toBe(200)
    const { approvals } = await productRows(setup.productId)
    expect(approvals).toMatchObject([
      { id: approvalId, user_id: null, input: null },
    ])
    expect((await api('POST', `/approvals/${approvalId}/approve`)).status).toBe(
      409,
    )
  },
)

it('deleting by the old id is in the log, and clears what it says of the merge', async () => {
  const path = `/users/${guest}/merge`
  expect((await api('POST', path, { into_user_id: asha })).status).toBe(200)
  expect((await api('DELETE', `/users/${guest}`)).status).toBe(200)
  const [deleted, merged] = await changes()
  expect(deleted).toMatchObject({ action: 'deleted', user_id: null })
  expect(merged).toMatchObject({ action: 'merged', user_id: null })
  expect(JSON.stringify(merged)).not.toContain(guest)
})
