import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { limits } from '../src/worker/limits'
import { type Account, call, createProduct, login, ping } from './api'
import {
  flowMessages,
  flowOf,
  hour,
  liveFlow,
  message,
  newFlowSetup,
  onlyRun,
  pump,
  tickPump,
  wait,
} from './flows'
import { connectMcp, createAgentKeyOk, type Mcp } from './mcp'
import { productRows } from './retention'
import type { Setup } from './rules'
import { identifyOk } from './unsubscribe'
import { trackOk } from './waits'

/** KWIK-3023: a product moves to another account once that one accepts, and nobody else notices. */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Mine = { session: string; productId: string }

const movePath = ({ productId }: Mine) => `/api/products/${productId}/move`

/** The clock stands still, and the log is sorted by time. */
const aMomentLater = () => vi.setSystemTime(Date.now() + 1)

function start(from: Mine, email: string, name = 'Shop') {
  aMomentLater()
  return call('POST', movePath(from), {
    session: from.session,
    body: { email, name },
  })
}

function cancel(from: Mine) {
  aMomentLater()
  return call('DELETE', movePath(from), { session: from.session })
}

type Offer = { id: string; product_name: string; from: string }

async function offersTo({ session }: Pick<Account, 'session'>) {
  const response = await call('GET', '/api/moves', { session })
  expect(response.status).toBe(200)
  return ((await response.json()) as { moves: Offer[] }).moves
}

function answer(
  { session }: Pick<Account, 'session'>,
  id: string,
  how: 'accept' | 'decline' = 'accept',
) {
  aMomentLater()
  return call('POST', `/api/moves/${id}/${how}`, { session })
}

async function offerOk(from: Mine, to: Account): Promise<string> {
  expect((await start(from, to.email)).status).toBe(201)
  const [offer] = await offersTo(to)
  return offer?.id ?? ''
}

async function moveOk(from: Mine, to: Account): Promise<Mine> {
  expect((await answer(to, await offerOk(from, to))).status).toBe(200)
  return { session: to.session, productId: from.productId }
}

async function emailOf(session: string): Promise<string> {
  const me = await call('GET', '/api/auth/me', { session })
  return ((await me.json()) as { account: { email: string } }).account.email
}

async function changesOf({ session, productId }: Mine) {
  const response = await call('GET', `/api/products/${productId}/changes`, {
    session,
  })
  return (
    (await response.json()) as {
      changes: {
        by: { name: string }
        action: string
        target: string
        details: object
      }[]
    }
  ).changes
}

async function errorOf(response: Response): Promise<string> {
  const { error } = (await response.json()) as { error: { code: string } }
  return `${response.status} ${error.code}`
}

async function newMine(name = 'Shop'): Promise<Mine & { email: string }> {
  const { session, email } = await login()
  return { session, email, productId: await createProduct(session, name) }
}

it('moves with everything in it: keys, agents, the log, and a person inside a flow who still gets the next message', async () => {
  const setup = await newFlowSetup()
  const to = await login()
  const owner = await emailOf(setup.session)
  await liveFlow(
    setup,
    flowOf([wait('s1', 3600), message('s2', setup.channelId, 'Your cart')]),
  )
  const agent = await createAgentKeyOk(setup, 'build')
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pump(setup)
  const inside = await onlyRun(setup.productId)
  expect(inside).toMatchObject({ status: 'active', step_id: 's1' })

  const id = await offerOk(setup, to)
  expect(await offersTo(to)).toEqual([
    expect.objectContaining({ product_name: 'Shop', from: owner }),
  ])
  // Until the answer it is the owner's alone.
  const paths = ['', '/flows', '/channels', '/keys', '/agent-keys', '/changes']
  const statuses = (session: string) =>
    Promise.all(
      paths.map(async (path) => {
        const response = await call(
          'GET',
          `/api/products/${setup.productId}${path}`,
          { session, env: setup.env },
        )
        return response.status
      }),
    )
  expect(await statuses(setup.session)).toEqual(paths.map(() => 200))
  expect(await statuses(to.session)).toEqual(paths.map(() => 404))

  const before = await productRows(setup.productId)
  expect((await answer(to, id)).status).toBe(200)
  const after = await productRows(setup.productId)

  expect(await statuses(setup.session)).toEqual(paths.map(() => 404))
  expect(await statuses(to.session)).toEqual(paths.map(() => 200))
  const listed = async (session: string) => {
    const response = await call('GET', '/api/products', { session })
    const { products } = (await response.json()) as {
      products: { id: string }[]
    }
    return products.map((product) => product.id)
  }
  expect(await listed(setup.session)).toEqual([])
  expect(await listed(to.session)).toEqual([setup.productId])
  expect(await offersTo(to)).toEqual([])

  // Only the owner, the offer and one line of the log are not what they were.
  const { products, product_moves, changes, ...rest } = before
  expect(after).toMatchObject(rest)
  expect(after.changes?.slice(0, -1)).toEqual(changes)
  expect([product_moves?.length, after.product_moves]).toEqual([1, []])
  expect(products?.[0]?.account_id).not.toBe(after.products?.[0]?.account_id)

  const mine = { session: to.session, productId: setup.productId }
  const [moved, offered, ...older] = await changesOf(mine)
  const emails = { name: 'Shop', from: owner, to: to.email }
  expect(moved).toMatchObject({
    by: { name: to.email },
    action: 'moved',
    target: 'product',
    details: emails,
  })
  expect(offered).toMatchObject({ action: 'offered', details: emails })
  // The screen says "you" for the reader's own email only.
  expect(new Set([offered, ...older].map((row) => row?.by.name))).toEqual(
    new Set([owner]),
  )

  expect((await ping(`Bearer ${setup.key}`)).status).toBe(200)
  await trackOk(setup, { event: 'app_opened', user_id: 'u_1' })
  const mcp = await connectMcp(agent.secret)
  expect((await mcp.client.listTools()).tools.length).toBeGreaterThan(5)
  expect((await mcp.tool('check_setup')).json.product_id).toBe(setup.productId)

  await tickPump(setup, Date.now() + hour + 60_000)
  expect(await flowMessages(setup.productId)).toEqual(['s2 sent'])
  expect(setup.receiver.received).toHaveLength(1)
  expect((await onlyRun(setup.productId)).id).toBe(inside.id)
})

/** An agent's request that waits for a person. */
async function askToDelete(mcp: Mcp): Promise<string> {
  const { json } = await mcp.tool('delete_person', { user_id: 'u_1' })
  expect(json.status).toBe('needs_approval')
  return String(json.approval_id)
}

it('an approval from before the move is decided by the new owner, and only by them', async () => {
  const setup: Setup = await newFlowSetup()
  await identifyOk(setup, 'u_1', { first_name: 'Asha' })
  await pump(setup)
  const { secret } = await createAgentKeyOk(setup, 'build')
  const approval = await askToDelete(await connectMcp(secret))
  const path = `/api/products/${setup.productId}/approvals/${approval}`
  const { session } = await moveOk(setup, await login())

  const old = { session: setup.session }
  expect((await call('GET', path, old)).status).toBe(404)
  expect((await call('POST', `${path}/approve`, old)).status).toBe(404)
  expect((await productRows(setup.productId)).profiles).toHaveLength(1)
  const approved = await call('POST', `${path}/approve`, { session })
  expect(await approved.json()).toMatchObject({ approval: { status: 'done' } })
  expect((await productRows(setup.productId)).profiles).toEqual([])
})

const week = limits.productMoveMs

it.each<
  [string, string, (from: Mine, to: Account, id: string) => Promise<Response>]
>([
  [
    'a second move while one waits',
    '409 move_waiting',
    async (from) => start(from, (await login()).email),
  ],
  [
    'accept by a third account',
    '404 not_found',
    async (_, __, id) => answer(await login(), id),
  ],
  ['accept by the owner', '404 not_found', (from, _, id) => answer(from, id)],
  [
    'decline by a third account',
    '404 not_found',
    async (_, __, id) => answer(await login(), id, 'decline'),
  ],
  [
    'cancel by the other account',
    '404 not_found',
    (from, to) => cancel({ ...from, session: to.session }),
  ],
  [
    'accept after 7 days',
    '404 not_found',
    (_, to, id) => {
      vi.setSystemTime(Date.now() + week)
      return answer(to, id)
    },
  ],
  [
    'a key on start',
    '403 person_only',
    (from) =>
      call('POST', movePath(from), {
        session: from.session,
        headers: { authorization: 'Bearer ca_x' },
        body: {},
      }),
  ],
])('refused, and nothing changed: %s', async (_, refusal, attempt) => {
  const from = await newMine()
  const to = await login()
  const id = await offerOk(from, to)
  const before = await productRows(from.productId)
  expect(await errorOf(await attempt(from, to, id))).toBe(refusal)
  expect(await productRows(from.productId)).toEqual(before)
})

it.each<
  [string, string, (from: Mine & { email: string }) => Promise<Response>]
>([
  [
    'an email with no account',
    '400 invalid_email',
    (from) => start(from, 'nobody@example.com'),
  ],
  [
    'the wrong name',
    '400 invalid_name',
    async (from) => start(from, (await login()).email, 'shop'),
  ],
  [
    'their own account',
    '400 invalid_email',
    (from) => start(from, from.email.toUpperCase()),
  ],
  [
    'the product of someone else',
    '404 not_found',
    async (from) => {
      const other = await login()
      return start({ ...from, session: other.session }, other.email)
    },
  ],
])('not started, and nothing changed: %s', async (_, refusal, attempt) => {
  const from = await newMine()
  const before = await productRows(from.productId)
  const accounts = () =>
    env.DB.prepare(
      "SELECT count(*) AS n FROM accounts WHERE email = 'nobody@example.com'",
    ).first('n')
  expect(await errorOf(await attempt(from))).toBe(refusal)
  expect(await productRows(from.productId)).toEqual(before)
  expect(await accounts()).toBe(0)
})

it('no key starts, cancels, accepts or declines a move, with a session or without', async () => {
  const setup = await newFlowSetup()
  const to = await login()
  const agent = await createAgentKeyOk(setup, 'build')
  const id = await offerOk(setup, to)
  const before = await productRows(setup.productId)
  for (const key of [setup.key, agent.secret]) {
    for (const [method, path, session] of [
      ['POST', movePath(setup), setup.session],
      ['DELETE', movePath(setup), setup.session],
      ['POST', `/api/moves/${id}/accept`, to.session],
      ['POST', `/api/moves/${id}/decline`, to.session],
    ] as const) {
      for (const as of [session, undefined]) {
        const response = await call(method, path, {
          session: as,
          headers: { authorization: `Bearer ${key}` },
        })
        expect(await errorOf(response)).toBe('403 person_only')
      }
    }
  }
  expect(await productRows(setup.productId)).toEqual(before)
})

it('cancelled, declined, run out or with its product deleted, an offer is over', async () => {
  const from = await newMine()
  const to = await login()

  const first = await offerOk(from, to)
  expect((await cancel(from)).status).toBe(200)
  expect((await answer(to, first)).status).toBe(404)
  expect((await cancel(from)).status).toBe(404)

  const second = await offerOk(from, to)
  expect((await answer(to, second, 'decline')).status).toBe(200)
  expect((await answer(to, second)).status).toBe(404)
  expect(
    (await changesOf(from))
      .slice(0, 4)
      .map(({ action, by }) => `${action} ${by.name}`),
  ).toEqual([
    `offer_declined ${to.email}`,
    `offered ${from.email}`,
    `offer_cancelled ${from.email}`,
    `offered ${from.email}`,
  ])

  const third = await offerOk(from, to)
  vi.setSystemTime(Date.now() + week)
  expect(await offersTo(to)).toEqual([])
  expect((await cancel(from)).status).toBe(404)
  // It is in nobody's way.
  const fourth = await offerOk(from, to)
  expect(fourth).not.toBe(third)

  const product = `/api/products/${from.productId}`
  const { session } = from
  expect((await call('DELETE', product, { session })).status).toBe(200)
  expect(await offersTo(to)).toEqual([])
  expect((await answer(to, fourth)).status).toBe(404)
  expect((await start(from, to.email)).status).toBe(404)
  const owner = await env.DB.prepare(
    `SELECT a.email FROM products p JOIN accounts a ON a.id = p.account_id WHERE p.id = ?1`,
  )
    .bind(from.productId)
    .first('email')
  expect(owner).toBe(from.email)
})

it('of two answers at once, one counts', async () => {
  const from = await newMine()
  const to = await login()
  const id = await offerOk(from, to)
  const statuses = (
    await Promise.all([answer(to, id), answer(to, id), cancel(from)])
  ).map(({ status }) => status)
  expect(statuses.filter((status) => status === 200)).toHaveLength(1)
  const over = (await productRows(from.productId)).changes?.filter(
    ({ action }) => action === 'moved' || action === 'offer_cancelled',
  )
  expect(over).toHaveLength(1)
})
