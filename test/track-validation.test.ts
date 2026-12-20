import { expect, it } from 'vitest'
import { call, createKeyOk } from './api'
import { eventRows, newIngest, track } from './ingest'

type ErrorBody = { error: { code: string; message: string } }

async function expectNothingStored(
  ingest: Awaited<ReturnType<typeof newIngest>>,
) {
  expect(await eventRows(ingest.productId)).toEqual([])
  expect(ingest.queue.sent).toEqual([])
}

it.each([
  ['no key', undefined],
  ['an unknown key', `Bearer ck_${'A'.repeat(43)}`],
  ['a key that is not a key', 'Bearer nonsense'],
])(
  'R2: %s answers 401 invalid_key and stores nothing',
  async (_label, header) => {
    const ingest = await newIngest()
    const response = await call('POST', '/v1/track', {
      env: ingest.env,
      headers: header === undefined ? {} : { authorization: header },
      body: { event: 'signed_up', user_id: 'u_1' },
    })
    expect(response.status).toBe(401)
    const body = (await response.json()) as ErrorBody
    expect(body.error.code).toBe('invalid_key')
    expect(body.error.message).toContain('Authorization')
    await expectNothingStored(ingest)
  },
)

it('R2: a revoked key answers 401 invalid_key and stores nothing', async () => {
  const ingest = await newIngest()
  // A key this isolate has never seen, so no cache keeps it alive.
  const revoked = await createKeyOk(ingest.session, ingest.productId, 'Old')
  const revoke = await call(
    'DELETE',
    `/api/products/${ingest.productId}/keys/${revoked.id}`,
    { session: ingest.session },
  )
  expect(revoke.status).toBe(200)

  const response = await track(
    { key: revoked.secret, env: ingest.env },
    { event: 'signed_up', user_id: 'u_1' },
  )
  expect(response.status).toBe(401)
  const body = (await response.json()) as ErrorBody
  expect(body.error.code).toBe('invalid_key')
  await expectNothingStored(ingest)
})

const valid = { event: 'signed_up', user_id: 'u_1' }

it.each([
  ['a missing event', { user_id: 'u_1' }, 'event'],
  ['a missing user_id', { event: 'signed_up' }, 'user_id'],
  ['an event of 101 characters', { ...valid, event: 'e'.repeat(101) }, 'event'],
  [
    'a user_id of 201 characters',
    { ...valid, user_id: 'u'.repeat(201) },
    'user_id',
  ],
  [
    'an event_id of 201 characters',
    { ...valid, event_id: 'x'.repeat(201) },
    'event_id',
  ],
  [
    'properties that is an array',
    { ...valid, properties: [1, 2] },
    'properties',
  ],
  [
    'properties that is a string',
    { ...valid, properties: 'big' },
    'properties',
  ],
  ['traits that is an array', { ...valid, traits: ['a'] }, 'traits'],
  ['traits that is a number', { ...valid, traits: 7 }, 'traits'],
  [
    'an occurred_at that is not ISO 8601',
    { ...valid, occurred_at: 'yesterday' },
    'occurred_at',
  ],
  [
    'an occurred_at that is a number',
    { ...valid, occurred_at: 1766000000000 },
    'occurred_at',
  ],
])(
  'R2: %s answers 400 invalid_body naming the field, and stores nothing',
  async (_label, body, field) => {
    const ingest = await newIngest()
    const response = await track(ingest, body)
    expect(response.status).toBe(400)
    const json = (await response.json()) as ErrorBody
    expect(json.error.code).toBe('invalid_body')
    expect(json.error.message).toContain(`"${field}"`)
    await expectNothingStored(ingest)
  },
)

it('R2: a body over 32 KB answers 413 and stores nothing', async () => {
  const ingest = await newIngest()
  const response = await track(ingest, {
    ...valid,
    properties: { blob: 'x'.repeat(33 * 1024) },
  })
  expect(response.status).toBe(413)
  const json = (await response.json()) as ErrorBody
  expect(json.error.code).toBe('body_too_large')
  expect(json.error.message).toContain('32 KB')
  await expectNothingStored(ingest)
})

it('R2: a valid body with the same key is accepted, so the cases above fail for their own reason', async () => {
  const ingest = await newIngest()
  const response = await track(ingest, valid)
  expect(response.status).toBe(202)
  expect(ingest.queue.sent).toHaveLength(1)
})
