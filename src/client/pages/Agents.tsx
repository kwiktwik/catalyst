import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { limits } from '../../worker/limits'
import { productTask } from '../agent-block'
import { AgentBlock, agentKeysQuery } from '../agent-key'
import { api, live, unwrap } from '../api'
import { RecentChanges } from '../changes'
import {
  Button,
  type Column,
  cardLook,
  ErrorLine,
  ErrorState,
  formatDate,
  formatTime,
  PageHeader,
  SkeletonRows,
  StatusBadge,
  Table,
  useConfirm,
  useToast,
} from '../ui'
import { productKey, useProductId } from './Product'

type AgentKey = {
  id: string
  name: string
  last4: string
  access: 'read' | 'build'
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

const accessWords: Record<AgentKey['access'], string> = {
  read: 'Read',
  build: 'Build',
}

/** Connected agents: what each may do, when it last called, and Revoke. */
function AgentKeys({ productId }: { productId: string }) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const query = agentKeysQuery(productId)
  // Live, so "Last used" shows that the agent got through.
  const list = useQuery({ ...query, ...live })
  const revoke = useMutation({
    mutationFn: (agentKeyId: string) =>
      unwrap(
        api.products[':id']['agent-keys'][':agentKeyId'].$delete({
          param: { id: productId, agentKeyId },
        }),
      ),
    onSuccess: () => toast('Agent key revoked'),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: query.queryKey }),
  })
  const askRevoke = async (key: AgentKey) => {
    const yes = await confirm({
      title: `Revoke "${key.name}"?`,
      body: 'The agent that uses it is refused on its next call.',
      confirm: 'Revoke',
    })
    if (yes) revoke.mutate(key.id)
  }
  const columns: Column<AgentKey>[] = [
    {
      label: 'Agent',
      cell: (key) => (
        <>
          <p className="font-medium [overflow-wrap:anywhere]">{key.name}</p>
          <p className="font-mono text-xs text-muted">ca_…{key.last4}</p>
        </>
      ),
    },
    {
      label: 'Access',
      width: 'md:w-28',
      wideOnly: true,
      cell: (key) => accessWords[key.access],
    },
    {
      label: 'Last used',
      width: 'w-28 md:w-48',
      cell: (key) =>
        key.last_used_at ? formatTime(key.last_used_at) : 'Not yet',
    },
    {
      label: 'Action',
      width: 'w-28 md:w-40',
      cell: (key) =>
        key.revoked_at ? (
          <>
            <StatusBadge tone="idle">Revoked</StatusBadge>
            <p className="mt-1 text-xs text-muted">
              {formatDate(key.revoked_at)}
            </p>
          </>
        ) : (
          <Button
            variant="quiet"
            disabled={revoke.isPending}
            onClick={() => askRevoke(key)}
          >
            Revoke
          </Button>
        ),
    },
  ]
  const keys: AgentKey[] = list.data?.keys ?? []
  const active = keys.filter((key) => !key.revoked_at).length
  return (
    <section>
      <h2 className="text-base font-semibold">Connected agents</h2>
      <p className="mt-1 text-muted">
        {list.data && keys.length === 0
          ? 'No agent has a key yet.'
          : `One key each${list.data ? `. ${active} of ${limits.activeAgentKeysPerProduct} active` : ''}.`}
      </p>
      <div className="mt-3 space-y-3">
        <ErrorLine message={revoke.error?.message} />
        {list.isPending ? <SkeletonRows /> : null}
        {list.isError ? (
          <ErrorState
            message={list.error.message}
            onRetry={() => list.refetch()}
          />
        ) : null}
        {keys.length > 0 ? (
          <Table
            label="Connected agents"
            columns={columns}
            rows={keys}
            rowKey={(key) => key.id}
          />
        ) : null}
      </div>
    </section>
  )
}

export function AgentsPage() {
  const productId = useProductId()
  const product = useQuery({
    queryKey: productKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].$get({ param: { id: productId } })),
  })
  return (
    <section className="space-y-6">
      <PageHeader title="Agents">
        Let your coding agent look at this product: what is set up, what went
        out, and why something did not.
      </PageHeader>
      <section className={`${cardLook} space-y-3 p-4 sm:p-6`}>
        <h2 className="text-base font-semibold">Connect an agent</h2>
        <AgentBlock
          productId={productId}
          task={productTask({
            id: productId,
            name: product.data?.product.name ?? '',
          })}
          named
          variant="primary"
        />
      </section>
      <AgentKeys productId={productId} />
      <RecentChanges productId={productId} />
    </section>
  )
}
