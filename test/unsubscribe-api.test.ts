import { expect, it } from 'vitest'
import { newSendIngest } from './rules'
import { suppressionRows, v1 } from './unsubscribe'

/** KWIK-1732 T6 (R6): `POST /v1/unsubscribe` and `POST /v1/resubscribe`. */

const body = { user_id: 'u_1', medium: 'email' }

it('T6: unsubscribing twice answers 200 and leaves one row from the API; resubscribing twice answers 200 and leaves none', async () => {
  const ingest = await newSendIngest()
  for (let i = 0; i < 2; i += 1) {
    expect((await v1(ingest, 'unsubscribe', body)).status).toBe(200)
    expect(await suppressionRows(ingest.productId)).toMatchObject([
      { medium: 'email', user_id: 'u_1', source: 'api' },
    ])
  }
  for (let i = 0; i < 2; i += 1) {
    expect((await v1(ingest, 'resubscribe', body)).status).toBe(200)
    expect(await suppressionRows(ingest.productId)).toEqual([])
  }
})

it('T6: a medium no kind has answers 400 and stores nothing', async () => {
  const ingest = await newSendIngest()
  for (const action of ['unsubscribe', 'resubscribe'] as const) {
    const response = await v1(ingest, action, {
      user_id: 'u_1',
      medium: 'carrier_pigeon',
    })
    expect(response.status, action).toBe(400)
  }
  expect(await suppressionRows(ingest.productId)).toEqual([])
})

it('T6: no write key answers 401 and changes nothing', async () => {
  const ingest = await newSendIngest()
  expect((await v1(ingest, 'unsubscribe', body, null)).status).toBe(401)
  expect(await suppressionRows(ingest.productId)).toEqual([])
  expect((await v1(ingest, 'unsubscribe', body)).status).toBe(200)
  expect((await v1(ingest, 'resubscribe', body, null)).status).toBe(401)
  expect(await suppressionRows(ingest.productId)).toHaveLength(1)
})
