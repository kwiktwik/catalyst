import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import { Navigate, Outlet, useNavigate } from 'react-router'
import { planFlowTask } from '../agent-block'
import { AskAgent } from '../agent-key'
import { api, live, unwrap } from '../api'
import {
  type Flow,
  flowPath,
  flowQuery,
  flowsKey,
  stateOf,
} from '../flows/model'
import { type StartId, startOf, starts } from '../flows/starts'
import { channelsQuery, eventNamesQuery } from '../rules/model'
import {
  ButtonLink,
  type Column,
  cardLook,
  EmptyState,
  ErrorLine,
  ErrorState,
  PageHeader,
  SkeletonRows,
  StatusBadge,
  Table,
} from '../ui'
import { productQuery, useProductId } from './Product'

/** `/flows`: the list, and `/flows/new`. The builder is in `Flow.tsx`. */

/** Around every flow screen: while flows are not on in this installation, their addresses are unknown ones. */
export function FlowsOnly() {
  const product = useQuery(productQuery(useProductId()))
  // The product's own screen shows that it could not be read.
  if (!product.data) return <SkeletonRows />
  return product.data.preview.includes('flows') ? (
    <Outlet />
  ) : (
    <Navigate to="/" replace />
  )
}

type Listed = InferResponseType<
  (typeof api.products)[':id']['flows']['$get'],
  200
>['flows'][number]

export function FlowsPage() {
  const productId = useProductId()
  const navigate = useNavigate()
  const list = useQuery({
    queryKey: flowsKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].flows.$get({ param: { id: productId } })),
    ...live,
  })
  const flows: Listed[] = list.data?.flows ?? []
  const newButton = (
    <ButtonLink to={flowPath(productId, 'new')} variant="primary">
      New flow
    </ButtonLink>
  )
  const columns: Column<Listed>[] = [
    { label: 'Flow', cell: (flow) => flow.name },
    {
      label: 'Starts with',
      wideOnly: true,
      cell: (flow) => flow.trigger_event || 'No event yet',
    },
    {
      label: 'State',
      width: 'w-32',
      cell: (flow) => {
        const { tone, label } = stateOf(flow)
        return <StatusBadge tone={tone}>{label}</StatusBadge>
      },
    },
  ]
  return (
    <section className="space-y-6">
      <PageHeader
        title="Flows"
        actions={flows.length > 0 ? newButton : undefined}
      >
        Messages with waits and conditions between them, started by one event.
      </PageHeader>
      {list.isPending ? <SkeletonRows /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {list.data && flows.length === 0 ? (
        <EmptyState title="No flows yet" action={newButton}>
          A flow sends more than one message, or waits and checks before it
          does: a reminder an hour after a cart was left, that stops when the
          order is paid.
        </EmptyState>
      ) : null}
      {flows.length > 0 ? (
        <Table
          label="Flows"
          columns={columns}
          rows={flows}
          rowKey={(flow) => flow.id}
          onOpen={(flow) => navigate(flowPath(productId, flow.id))}
        />
      ) : null}
    </section>
  )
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
