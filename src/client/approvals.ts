import type { InferResponseType } from 'hono/client'
import { api, unwrap } from './api'

/** What agents ask a person to approve (docs/MCP.md), for its page and the Agents screen. */

export type ApprovalView = InferResponseType<
  (typeof api.products)[':id']['approvals'][':approvalId']['$get'],
  200
>

export function approvalPath(productId: string, approvalId: string): string {
  return `/products/${productId}/approvals/${encodeURIComponent(approvalId)}`
}

export function approvalsQuery(productId: string) {
  return {
    queryKey: ['approvals', productId] as const,
    queryFn: () =>
      unwrap(api.products[':id'].approvals.$get({ param: { id: productId } })),
  }
}

export function approvalQuery(productId: string, approvalId: string) {
  return {
    queryKey: ['approvals', productId, approvalId] as const,
    queryFn: () =>
      unwrap(
        api.products[':id'].approvals[':approvalId'].$get({
          param: { id: productId, approvalId },
        }),
      ),
  }
}

/** "Expires in 23 h", and in the last hour "Expires in 12 min". */
export function expiresIn(iso: string | null, now = Date.now()): string {
  if (iso === null) return ''
  const minutes = Math.max(1, Math.floor((Date.parse(iso) - now) / 60_000))
  return minutes < 60
    ? `Expires in ${minutes} min`
    : `Expires in ${Math.floor(minutes / 60)} h`
}
