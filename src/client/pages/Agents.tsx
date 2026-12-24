import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { limits } from '../../worker/limits'
import { productTask } from '../agent-block'
import { AgentBlock, agentKeysQuery, isActiveAgent } from '../agent-key'
import { api, live, unwrap } from '../api'
import { approvalPath, approvalsQuery, expiresIn } from '../approvals'
import { RecentChanges } from '../changes'
import {
  Button,
  ButtonLink,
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
  /** `null`: it signed in with the browser. */
  last4: string | null
  access: 'read' | 'build'
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
  expires_at: string | null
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
    onSuccess: ({ key }) =>
      toast(key.last4 === null ? 'Agent revoked' : 'Agent key revoked'),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: query.queryKey }),
  })
  const askRevoke = async (key: AgentKey) => {
    const yes = await confirm({
      title: `Revoke "${key.name}"?`,
      body:
        key.last4 === null
          ? 'It is refused on its next call. To come back it has to sign in again.'
          : 'The agent that uses it is refused on its next call.',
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
          {key.last4 === null ? (
            <p className="text-xs text-muted">Signed in with the browser</p>
          ) : (
            <p className="font-mono text-xs text-muted">ca_…{key.last4}</p>
          )}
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
        ) : key.expires_at && !isActiveAgent(key) ? (
          <>
            <StatusBadge tone="idle">Signed out</StatusBadge>
            <p className="mt-1 text-xs text-muted">
              {formatDate(key.expires_at)}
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
  const active = keys.filter(isActiveAgent).length
  const signIn = list.data?.sign_in ?? false
  return (
    <section>
      <h2 className="text-base font-semibold">Connected agents</h2>
      <p className="mt-1 text-muted">
        {list.data && keys.length === 0
          ? signIn
            ? 'No agent is connected yet.'
            : 'No agent has a key yet.'
          : `${signIn ? 'Each has its own access' : 'One key each'}${list.data ? `. ${active} of ${limits.activeAgentKeysPerProduct} active` : ''}.`}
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

/** What agents asked for and a person has to decide. */
function WaitingApprovals({ productId }: { productId: string }) {
  const list = useQuery({ ...approvalsQuery(productId), ...live })
  const approvals = list.data?.approvals ?? []
  return (
    <section>
      <h2 className="text-base font-semibold">Waiting for you</h2>
      <p className="mt-1 text-muted">
        {list.data && approvals.length === 0
          ? 'No agent waits for an approval.'
          : 'Nothing happens until you approve it. A request expires after 24 hours.'}
      </p>
      <div className="mt-3 space-y-3">
        {list.isPending ? <SkeletonRows rows={1} /> : null}
        {list.isError ? (
          <ErrorState
            message={list.error.message}
            onRetry={() => list.refetch()}
          />
        ) : null}
        {approvals.length > 0 ? (
          <ul
            aria-label="Waiting for you"
            className={`${cardLook} divide-y divide-line`}
          >
            {approvals.map((approval) => (
              <li
                key={approval.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
                  <p className="font-medium">
                    {approval.agent} asks to {approval.ask}
                  </p>
                  <p className="text-xs text-muted">
                    {expiresIn(approval.expires_at)}
                  </p>
                </div>
                <ButtonLink to={approvalPath(productId, approval.id)}>
                  Look
                </ButtonLink>
              </li>
            ))}
          </ul>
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
        Let your coding agent look at this product and set it up. What sends
        real messages or deletes something waits here for you.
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
      <WaitingApprovals productId={productId} />
      <AgentKeys productId={productId} />
      <RecentChanges productId={productId} />
    </section>
  )
}
