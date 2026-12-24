import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Outlet, useNavigate } from 'react-router'
import { planFlowTask } from '../agent-block'
import { AskAgent } from '../agent-key'
import { api, unwrap } from '../api'
import { type Flow, flowPath, flowQuery, flowsKey } from '../flows/model'
import { type StartId, startOf, starts } from '../flows/starts'
import { Moved } from '../moved'
import { channelsQuery, eventNamesQuery, rulePath } from '../rules/model'
import {
  cardLook,
  ErrorLine,
  ErrorState,
  linkLook,
  PageHeader,
  SkeletonRows,
} from '../ui'
import { useFlowsOn, useProductId } from './Product'

/** `/flows/new`. The list is in `Rules.tsx`, the builder in `Flow.tsx`. */

/** Around every flow screen: with flows switched off in this installation, their addresses lead to the rules. */
export function FlowsOnly() {
  const productId = useProductId()
  const flowsOn = useFlowsOn()
  // The product's own screen shows that it could not be read.
  if (flowsOn === undefined) return <SkeletonRows />
  return flowsOn ? <Outlet /> : <Moved to={rulePath(productId)} />
}

/** Three starting points, and the block that lets an agent plan one. */
export function NewFlowPage() {
  const productId = useProductId()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const channels = useQuery(channelsQuery(productId))
  const eventNames = useQuery(eventNamesQuery(productId))
  const create = useMutation({
    mutationFn: async (id: StartId) => {
      const { flow } = await unwrap(
        api.products[':id'].flows.$post({
          param: { id: productId },
          json: startOf(
            id,
            channels.data?.channels ?? [],
            eventNames.data?.event_names ?? [],
          ),
        }),
      )
      return flow as Flow
    },
    onSuccess: (flow) => {
      queryClient.setQueryData(flowQuery(productId, flow.id).queryKey, flow)
      void queryClient.invalidateQueries({ queryKey: flowsKey(productId) })
      // Back goes to where the new flow was started from.
      navigate(flowPath(productId, flow.id), { replace: true })
    },
  })
  if (channels.isPending || eventNames.isPending) return <SkeletonRows />
  const failed = [channels, eventNames].filter((query) => query.isError)
  if (failed[0]?.error) {
    return (
      <ErrorState
        message={failed[0].error.message}
        onRetry={() => {
          for (const query of failed) void query.refetch()
        }}
      />
    )
  }
  return (
    <section className="space-y-6">
      <PageHeader title="New flow">
        Choose how to begin. Everything can be changed after, and nothing is
        sent before you turn it on.
      </PageHeader>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {starts.map((start) => (
          <li key={start.id}>
            <button
              type="button"
              disabled={create.isPending}
              onClick={() => create.mutate(start.id)}
              className={`${cardLook} flex h-full w-full flex-col p-4 text-left hover:border-accent disabled:opacity-50`}
            >
              <span className="font-semibold">{start.label}</span>
              <span className="mt-1 text-muted">{start.note}</span>
            </button>
          </li>
        ))}
      </ul>
      <ErrorLine message={create.error?.message} />
      <p className="text-muted">
        One message is enough?{' '}
        <Link to={rulePath(productId, 'new')} className={linkLook}>
          Create a rule
        </Link>
      </p>
      <div className={`${cardLook} p-4 sm:p-6`}>
        <AskAgent
          productId={productId}
          task={planFlowTask(
            `${window.location.origin}${flowPath(productId, 'new')}`,
          )}
          heading="h2"
        />
      </div>
    </section>
  )
}
