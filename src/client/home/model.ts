import type { InferResponseType } from 'hono/client'
import { api, unwrap } from '../api'

/** What Home reads: `GET /api/products/:id/status`. */

export type Status = InferResponseType<
  (typeof api.products)[':id']['status']['$get'],
  200
>

export type SetupStep = Status['steps'][number]
export type Problem = Status['problems'][number]

export function statusKey(productId: string) {
  return ['status', productId] as const
}

export function statusQuery(productId: string) {
  return {
    queryKey: statusKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].status.$get({ param: { id: productId } })),
    // A step ticks itself within 5 seconds. The daily view is only looked at.
    refetchInterval: (query: { state: { data?: Status } }) =>
      query.state.data?.sending ? 60_000 : 4000,
    refetchIntervalInBackground: false,
  }
}
