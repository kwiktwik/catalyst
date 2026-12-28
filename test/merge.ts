import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import { call } from './api'
import type { Ingest } from './ingest'

/** Helpers for the merge tests (docs/MERGE.md). A is `guest`, and B is `asha` unless a test says otherwise. */

export const guest = 'guest_1'
export const asha = 'u_asha'

type Caller = Pick<Ingest, 'key' | 'env'>

/** `POST /v1/merge`: `from` is part of `into` from then on. */
export function merge(
  caller: Caller,
  from = guest,
  into = asha,
): Promise<Response> {
  return call('POST', '/v1/merge', {
    env: caller.env,
    headers: { authorization: `Bearer ${caller.key}` },
    body: { user_id: from, into_user_id: into },
  })
}

export async function mergeOk(
  caller: Caller,
  from = guest,
  into = asha,
): Promise<{ user_id: string; merged_user_id: string; finished: boolean }> {
  const response = await merge(caller, from, into)
  const text = await response.text()
  expect(response.status, text).toBeLessThan(300)
  return JSON.parse(text)
}

/** Whose rows a table has, each user once. */
export async function usersIn(
  table: string,
  productId: string,
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM ${table} WHERE product_id = ?1 AND user_id IS NOT NULL ORDER BY user_id`,
  )
    .bind(productId)
    .all<{ user_id: string }>()
  return results.map((row) => row.user_id)
}

/** Every table that has a `user_id`, from the schema itself. */
export async function userTables(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT t.name FROM sqlite_master t JOIN pragma_table_info(t.name) c
     WHERE t.type = 'table' AND c.name = 'user_id' ORDER BY t.name`,
  ).all<{ name: string }>()
  return results.map((row) => row.name)
}

/** So many events of one user, stored as the consumer leaves them. */
export async function seedEvents(
  productId: string,
  userId: string,
  count: number,
  name = 'opened',
): Promise<void> {
  const at = Date.now() - 60_000
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
     INSERT INTO events (product_id, event_id, name, user_id, occurred_at, received_at, properties, flows_decided_at)
     SELECT ?1, ?3 || ':' || ?2 || ':' || i, ?3, ?2, ?5 + i, ?5 + i, '{}', ?5 FROM n`,
  )
    .bind(productId, userId, name, count, at)
    .run()
}
