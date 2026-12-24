import { useQuery } from '@tanstack/react-query'
import { useParams } from 'react-router'
import { ApiError } from '../api'
import { FlowBuilder } from '../flows/builder'
import { flowPath, flowQuery } from '../flows/model'
import {
  type Channel,
  channelsQuery,
  eventNamesQuery,
  type Kind,
  kindsQuery,
} from '../rules/model'
import { ButtonLink, EmptyState, ErrorState, SkeletonRows } from '../ui'
import { useProductId } from './Product'

/** `/flows/:flowId`: the builder of one flow. */
export function FlowPage() {
  const productId = useProductId()
  const { flowId = '' } = useParams()
  const flow = useQuery(flowQuery(productId, flowId))
  const channels = useQuery(channelsQuery(productId))
  const kinds = useQuery(kindsQuery)
  const eventNames = useQuery(eventNamesQuery(productId))

  if (flow.error instanceof ApiError && flow.error.status === 404) {
    return (
      <EmptyState
        title="No such flow"
        action={
          <ButtonLink to={flowPath(productId)} variant="primary">
            Go to Flows
          </ButtonLink>
        }
      >
        It was deleted, or this product never had it.
      </EmptyState>
    )
  }
  // A failed refetch keeps what was read before, and the builder with it.
  if (!flow.data || !channels.data || !kinds.data) {
    const failed = [flow, channels, kinds].filter((query) => query.isError)
    const [first] = failed
    return first?.error ? (
      <ErrorState
        message={first.error.message}
        onRetry={() => {
          for (const query of failed) void query.refetch()
        }}
      />
    ) : (
      <SkeletonRows />
    )
  }
  return (
    <FlowBuilder
      key={flowId}
      productId={productId}
      flow={flow.data}
      channels={channels.data.channels as Channel[]}
      kinds={kinds.data.kinds as Kind[]}
      seenEvents={eventNames.data?.event_names ?? []}
    />
  )
}
