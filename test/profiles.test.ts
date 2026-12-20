import { expect, it } from 'vitest'
import { drain, identify, newIngest, readUser, track } from './ingest'

it('R4: a profile written by identify is readable straight after the 200, before any queue runs', async () => {
  const ingest = await newIngest()
  const response = await identify(ingest, {
    user_id: 'u_42',
    traits: { email: 'asha@example.com', first_name: 'Asha' },
  })
  expect(response.status).toBe(200)
  expect(ingest.queue.sent).toEqual([])

  const user = await readUser(ingest, 'u_42')
  expect(user.profile?.traits).toEqual({
    email: 'asha@example.com',
    first_name: 'Asha',
  })
})

it('R4: traits on a track call create the profile once the event is consumed', async () => {
  const ingest = await newIngest()
  const response = await track(ingest, {
    event: 'signed_up',
    user_id: 'u_7',
    traits: { phone: '+919800000000', vip: true, tags: ['a'] },
  })
  expect(response.status).toBe(202)
  await drain(ingest)

  const user = await readUser(ingest, 'u_7')
  expect(user.profile?.traits).toEqual({
    phone: '+919800000000',
    vip: true,
    tags: ['a'],
  })
  expect(user.events).toHaveLength(1)
})

it('R4: a merge adds one key, changes one and removes one with null; the rest stay', async () => {
  const ingest = await newIngest()
  await identify(ingest, {
    user_id: 'u_1',
    traits: { email: 'a@example.com', plan: 'free', city: 'Pune' },
  })
  const response = await identify(ingest, {
    user_id: 'u_1',
    traits: { first_name: 'Asha', plan: 'pro', city: null },
  })
  expect(response.status).toBe(200)
  expect((await readUser(ingest, 'u_1')).profile?.traits).toEqual({
    email: 'a@example.com',
    plan: 'pro',
    first_name: 'Asha',
  })
})

it('R4: track traits merge into what identify wrote, key by key', async () => {
  const ingest = await newIngest()
  await identify(ingest, {
    user_id: 'u_1',
    traits: { email: 'a@example.com', plan: 'free', city: 'Pune' },
  })
  await track(ingest, {
    event: 'upgraded',
    user_id: 'u_1',
    traits: { phone: '+919800000001', plan: 'pro', city: null },
  })
  await drain(ingest)
  expect((await readUser(ingest, 'u_1')).profile?.traits).toEqual({
    email: 'a@example.com',
    plan: 'pro',
    phone: '+919800000001',
  })
})

it('R4: identify with a bad body answers 400 invalid_body and writes no profile', async () => {
  const ingest = await newIngest()
  const response = await identify(ingest, { user_id: 'u_1', traits: 'x' })
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: { code: 'invalid_body' },
  })
  expect((await readUser(ingest, 'u_1')).profile).toBeNull()
})
