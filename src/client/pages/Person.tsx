import {
  useInfiniteQuery,
  useIsFetching,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useState } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router'
import { type FlowMoment, flowMomentSentence } from '../../worker/explain'
import { type RunKey, runKeyWords } from '../../worker/flows/key'
import { durationLabel } from '../../worker/flows/words'
import { personTask } from '../agent-block'
import { AskAgent } from '../agent-key'
import { api, live, unwrap } from '../api'
import { flowPath, flowPeoplePath } from '../flows/model'
import { MergedIds, MergePerson } from '../merge'
import { type Delivery, MessageDrawer, MessageStatus } from '../message-drawer'
import { personPath } from '../paths'
import {
  Button,
  type Column,
  cardLook,
  EmptyState,
  ErrorLine,
  ErrorState,
  formatTime,
  inputBase,
  linkLook,
  PageHeader,
  SkeletonRows,
  Table,
  useConfirm,
  useToast,
} from '../ui'
import { EventDrawer, type EventItem, JsonBlock } from './Events'
import { useFlowsOn, useProductId, useTransactionalOn } from './Product'

type Suppression = {
  medium: string
  source: 'link' | 'api' | 'dashboard' | 'reply' | 'provider' | 'complaint'
  /** `marketing`: transactional messages still go out. */
  reach: 'marketing' | 'everything'
  by_address: boolean
  created_at: string
}

/** What a person gets on one medium. */
const states = {
  all: 'Gets everything',
  marketing: 'No marketing',
  everything: 'Nothing',
} as const

type State = keyof typeof states

const sourceWords: Record<Suppression['source'], string> = {
  link: 'with the link in a message',
  api: 'through the API',
  dashboard: 'on the dashboard',
  reply: 'by replying to a message',
  provider: 'in the settings of the messaging app',
  complaint: 'by marking a message as spam',
}

type Bounced = {
  medium: string
  address: string
  reason: string
  bounced_at: string
}

/** That nothing goes to their address any more, and the way back. A switch below does not change it. */
function BouncedAddress({
  productId,
  userId,
  bounced,
}: {
  productId: string
  userId: string
  bounced: Bounced
}) {
  const { medium, address } = bounced
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const allow = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].bounces[':medium'].$delete({
          param: { id: productId, userId: encodeURIComponent(userId), medium },
        }),
      ),
    onSuccess: () => toast('Address allowed'),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ['user', productId, userId] }),
  })
  const ask = async () => {
    const yes = await confirm({
      title: `Send to ${address} again?`,
      body: 'Only when you know that it works now: more bounces harm how all your messages are delivered. The provider may keep its own list of such addresses, so take it off there too.',
      confirm: 'Allow address',
    })
    if (yes) allow.mutate()
  }
  return (
    <div className="mt-3 border-t border-line pt-3">
      <p className="font-medium text-bad">This address cannot be delivered</p>
      <p className="text-muted [overflow-wrap:anywhere]">
        {address} bounced {formatTime(bounced.bounced_at)}, so nothing goes to
        it, transactional messages included. {bounced.reason}
      </p>
      <div className="mt-2">
        <Button variant="quiet" disabled={allow.isPending} onClick={ask}>
          Allow this address again
        </Button>
      </div>
      <ErrorLine message={allow.error?.message} />
    </div>
  )
}

function MediumRow({
  productId,
  userId,
  medium,
  suppression,
  bounced,
  hasSwitch,
}: {
  productId: string
  userId: string
  medium: string
  suppression: Suppression | undefined
  bounced: Bounced | undefined
  hasSwitch: boolean
}) {
  const queryClient = useQueryClient()
  const change = useMutation({
    mutationFn: async (to: State) => {
      const route = api.products[':id'].users[':userId'].suppressions[':medium']
      const param = {
        id: productId,
        userId: encodeURIComponent(userId),
        medium,
      }
      return to === 'all'
        ? unwrap(route.$delete({ param }))
        : unwrap(route.$post({ param, query: { reach: to } }))
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ['user', productId, userId] }),
  })
  const on = suppression === undefined
  const hasKinds = useTransactionalOn()
  const state: State = suppression?.reach ?? 'all'
  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="font-medium">{medium}</p>
          <p className="text-muted">
            {suppression
              ? `${suppression.by_address ? 'Address unsubscribed' : 'Unsubscribed'}${suppression.reach === 'marketing' ? ' from marketing' : ''} ${formatTime(suppression.created_at)}, ${sourceWords[suppression.source]}`
              : bounced
                ? 'Subscribed'
                : 'Gets messages'}
          </p>
        </div>
        {hasSwitch && hasKinds ? (
          <select
            aria-label={`What they get on ${medium}`}
            value={change.isPending ? change.variables : state}
            disabled={change.isPending}
            onChange={(event) => change.mutate(event.target.value as State)}
            className={`${inputBase} shrink-0`}
          >
            {Object.entries(states).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        ) : hasSwitch ? (
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={`Gets ${medium} messages`}
            disabled={change.isPending}
            onClick={() => change.mutate(on ? 'everything' : 'all')}
            className={`relative h-6 w-11 shrink-0 rounded-full disabled:opacity-50 ${on ? 'bg-accent' : 'bg-line-strong'}`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-card transition-transform ${on ? 'translate-x-5' : ''}`}
            />
          </button>
        ) : null}
      </div>
      <ErrorLine message={change.error?.message} />
      {bounced ? (
        <BouncedAddress
          productId={productId}
          userId={userId}
          bounced={bounced}
        />
      ) : null}
    </li>
  )
}

/** Each medium the person can be reached on, with a switch, and any other they unsubscribed from. */
function Subscriptions({
  productId,
  userId,
  mediums,
  suppressions,
  bounced,
}: {
  productId: string
  userId: string
  mediums: string[]
  suppressions: Suppression[]
  bounced: Bounced[]
}) {
  const hasKinds = useTransactionalOn()
  const all = [
    ...new Set([...mediums, ...suppressions.map((row) => row.medium)]),
  ]
  return (
    <section>
      <h2 className="text-base font-semibold">Subscriptions</h2>
      <p className="mt-1 text-muted">
        {hasKinds
          ? 'No marketing: only transactional messages, like an order confirmation, still go out there.'
          : 'On: this person gets messages there. Turn a switch off to stop them all.'}
      </p>
      <ul className={`${cardLook} mt-3 divide-y divide-line`}>
        {all.map((medium) => (
          <MediumRow
            key={medium}
            productId={productId}
            userId={userId}
            medium={medium}
            suppression={suppressions.find((row) => row.medium === medium)}
            bounced={bounced.find((row) => row.medium === medium)}
            hasSwitch={mediums.includes(medium)}
          />
        ))}
      </ul>
    </section>
  )
}

type FlowOf = {
  id: string
  name: string
  at: {
    step_id: string | null
    wait_seconds: number | null
    times: number
    key: RunKey | null
    wait_ends_at: string
  }[]
}

/** The flows the person is in now, where, and the way out. */
function InFlows({ productId, userId }: { productId: string; userId: string }) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const param = { id: productId, userId: encodeURIComponent(userId) }
  const list = useQuery({
    // Under the person's own key, as the timeline.
    queryKey: ['user', productId, userId, 'flows'],
    queryFn: () =>
      unwrap(api.products[':id'].users[':userId'].flows.$get({ param })),
    ...live,
  })
  const remove = useMutation({
    mutationFn: (flow: FlowOf) =>
      unwrap(
        api.products[':id'].users[':userId'].flows[':flowId'].$delete({
          param: { ...param, flowId: flow.id },
        }),
      ),
    onSuccess: ({ removed }) =>
      toast(removed ? 'Removed from the flow' : 'They had left the flow'),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ['user', productId, userId] }),
  })
  const ask = async (flow: FlowOf) => {
    const yes = await confirm({
      title: `Remove "${userId}" from "${flow.name}"?`,
      body: 'They get nothing more from it now. The next event that starts the flow takes them in again.',
      confirm: 'Remove from flow',
    })
    if (yes) remove.mutate(flow)
  }
  const flows: FlowOf[] = list.data?.flows ?? []
  return (
    <section>
      <h2 className="text-base font-semibold">In flows</h2>
      <div className="mt-3">
        {list.isPending ? <SkeletonRows rows={1} /> : null}
        {list.isError ? (
          <ErrorState
            message={list.error.message}
            onRetry={() => list.refetch()}
          />
        ) : null}
        {list.data && flows.length === 0 ? (
          <p className="text-muted">In no flow now.</p>
        ) : null}
        {flows.length > 0 ? (
          <ul
            aria-label="In flows"
            className={`${cardLook} divide-y divide-line`}
          >
            {flows.map((flow) => (
              <li
                key={flow.id}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1 basis-40">
                  <Link
                    to={flowPeoplePath(productId, flow.id)}
                    className={`${linkLook} font-medium [overflow-wrap:anywhere]`}
                  >
                    {flow.name}
                  </Link>
                  {flow.at.map((at) => (
                    <p
                      key={`${at.step_id} ${at.wait_ends_at} ${at.key?.value}`}
                      className="text-muted"
                    >
                      {at.key ? `${runKeyWords(at.key)}: ` : null}
                      {at.step_id === null
                        ? 'Just came in'
                        : `Wait${at.wait_seconds === null ? '' : ` ${durationLabel(at.wait_seconds)}`}, until ${formatTime(at.wait_ends_at)}`}
                      {at.times > 1 ? `, and ${at.times - 1} more there` : null}
                    </p>
                  ))}
                </div>
                <Button
                  variant="quiet"
                  disabled={remove.isPending}
                  onClick={() => ask(flow)}
                >
                  Remove from flow
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <ErrorLine message={remove.error?.message} />
      </div>
    </section>
  )
}

/** Removes the user after a confirm; the page then shows the empty state. */
function DeleteUser({
  productId,
  userId,
}: {
  productId: string
  userId: string
}) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const remove = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].$delete({
          param: { id: productId, userId: encodeURIComponent(userId) },
        }),
      ),
    onSuccess: () => {
      toast('User deleted')
      void queryClient.invalidateQueries({ queryKey: ['people', productId] })
      return queryClient.invalidateQueries({
        queryKey: ['user', productId, userId],
      })
    },
  })
  const ask = async () => {
    const yes = await confirm({
      title: `Delete "${userId}"?`,
      body: 'Their traits, events and messages, also those of a user id that was merged into them, are removed for good, and messages still waiting are not sent. Unsubscribes are kept.',
      confirm: 'Delete',
    })
    if (yes) remove.mutate()
  }
  return (
    <div>
      <Button variant="quiet" disabled={remove.isPending} onClick={ask}>
        Delete this user
      </Button>
      <ErrorLine message={remove.error?.message} />
    </div>
  )
}

type TimelineItem = { at: string } & (
  | { type: 'event'; event: EventItem }
  | { type: 'message'; delivery: Delivery }
  | {
      type: 'flow'
      id: string
      flow_id: string
      flow_name: string | null
      flow_deleted: boolean
      key: RunKey | null
      moment: FlowMoment
    }
  | {
      type: 'unsubscribe'
      medium: string
      source: Suppression['source']
      reach: Suppression['reach']
    }
)

function itemKey(item: TimelineItem): string {
  switch (item.type) {
    case 'event':
      return `event ${item.event.event_id}`
    case 'message':
      return `message ${item.delivery.id}`
    case 'flow':
      return `flow ${item.id}`
    case 'unsubscribe':
      return `unsubscribe ${item.medium}`
  }
}

const timelineColumns: Column<TimelineItem>[] = [
  {
    label: 'What',
    width: 'w-2/5 md:w-1/3',
    cell: (item) => {
      switch (item.type) {
        case 'event':
          return <span className="font-mono">{item.event.name}</span>
        case 'message':
          return `Message: ${item.delivery.rule_name ?? item.delivery.rule_id}`
        case 'flow':
          return `Flow: ${item.flow_name ?? item.flow_id}${item.key ? `, ${runKeyWords(item.key)}` : ''}`
        case 'unsubscribe':
          return <span className="font-medium">Unsubscribed</span>
      }
    },
  },
  {
    label: 'Details',
    cell: (item) => (
      <>
        {item.type === 'message' ? (
          <MessageStatus delivery={item.delivery} />
        ) : item.type === 'event' ? (
          <p className="truncate font-mono text-xs text-muted">
            {Object.keys(item.event.properties).length > 0
              ? JSON.stringify(item.event.properties)
              : 'No properties'}
          </p>
        ) : item.type === 'flow' ? (
          <p className="text-muted">{flowMomentSentence(item.moment)}</p>
        ) : (
          <p className="text-muted">
            From {item.reach === 'marketing' ? 'marketing on ' : ''}
            {item.medium}, {sourceWords[item.source]}
          </p>
        )}
        <p className="mt-1 text-xs text-muted md:hidden">
          {formatTime(item.at)}
        </p>
      </>
    ),
  },
  {
    label: 'Time',
    wideOnly: true,
    width: 'md:w-40',
    cell: (item) => formatTime(item.at),
  },
]

function timelineKey(productId: string, userId: string) {
  // Under the person's own key, so what changes the person reads both again.
  return ['user', productId, userId, 'timeline'] as const
}

/** Events, messages, steps in flows and unsubscribes in one list, newest first. */
function Timeline({
  productId,
  userId,
}: {
  productId: string
  userId: string
}) {
  const [opened, setOpened] = useState<TimelineItem | null>(null)
  const navigate = useNavigate()
  const flowsOn = useFlowsOn()
  const list = useInfiniteQuery({
    queryKey: timelineKey(productId, userId),
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      unwrap(
        api.products[':id'].users[':userId'].timeline.$get({
          param: { id: productId, userId: encodeURIComponent(userId) },
          query: pageParam ? { before: pageParam } : {},
        }),
      ),
    getNextPageParam: (last) => last.next_before ?? undefined,
  })
  const items: TimelineItem[] =
    list.data?.pages.flatMap((page) => page.items) ?? []
  const close = () => setOpened(null)
  return (
    <section className="min-w-0">
      <h2 className="text-base font-semibold">Timeline</h2>
      <div className="mt-3 space-y-4">
        {list.isPending ? <SkeletonRows /> : null}
        {list.isError ? (
          <ErrorState
            message={list.error.message}
            onRetry={() => list.refetch()}
          />
        ) : null}
        {list.data && items.length === 0 ? (
          <p className="text-muted">No events or messages yet.</p>
        ) : null}
        {items.length > 0 ? (
          <Table
            label="Timeline"
            columns={timelineColumns}
            rows={items}
            rowKey={itemKey}
            onOpen={(item) =>
              item.type === 'flow'
                ? navigate(flowPath(productId, item.flow_id))
                : setOpened(item)
            }
            canOpen={(item) =>
              item.type === 'flow'
                ? flowsOn === true && !item.flow_deleted
                : item.type !== 'unsubscribe'
            }
          />
        ) : null}
        {list.hasNextPage ? (
          <Button
            variant="quiet"
            disabled={list.isFetchingNextPage}
            onClick={() => list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? 'Loading…' : 'Older'}
          </Button>
        ) : null}
      </div>
      {opened?.type === 'event' ? (
        <EventDrawer
          productId={productId}
          event={opened.event}
          onClose={close}
        />
      ) : opened?.type === 'message' ? (
        <MessageDrawer
          productId={productId}
          deliveryId={opened.delivery.id}
          listed={opened.delivery}
          onClose={close}
        />
      ) : null}
    </section>
  )
}

const movingEvery = 15_000

/** One person: traits and subscriptions, and everything that happened in one timeline. */
export function PersonPage() {
  const productId = useProductId()
  const userId = useParams().userId ?? ''
  const flowsOn = useFlowsOn()
  const user = useQuery({
    queryKey: ['user', productId, userId],
    queryFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].$get({
          // `hc` puts the value in the path as it is, so `?` or `#` in an id would cut it.
          param: { id: productId, userId: encodeURIComponent(userId) },
        }),
      ),
    // Until what a merge moves is here.
    refetchInterval: (query) =>
      query.state.data?.merged.moving ? movingEvery : false,
  })
  const queryClient = useQueryClient()
  const refreshing =
    useIsFetching({ queryKey: ['user', productId, userId] }) > 0
  const data = user.data
  // Their old id, in a saved link say: they are the person it was merged into.
  if (data && data.user_id !== userId) {
    return <Navigate replace to={personPath(productId, data.user_id)} />
  }
  const unknown =
    data != null && data.profile == null && data.events.length === 0
  const subscriptions = data ? (
    <Subscriptions
      productId={productId}
      userId={userId}
      mediums={data.mediums}
      suppressions={data.unsubscribed}
      bounced={data.bounced}
    />
  ) : null

  return (
    <section className="space-y-6">
      <div className="space-y-2">
        <Link to={`/products/${productId}/people`} className={linkLook}>
          ← People
        </Link>
        <PageHeader
          title={userId}
          mono
          actions={
            <Button
              variant="quiet"
              disabled={refreshing}
              onClick={() =>
                queryClient.invalidateQueries({
                  queryKey: ['user', productId, userId],
                })
              }
            >
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </Button>
          }
        />
        {data ? (
          <MergedIds ids={data.merged.user_ids} moving={data.merged.moving} />
        ) : null}
      </div>
      {user.isPending ? <SkeletonRows /> : null}
      {user.isError ? (
        <ErrorState
          message={user.error.message}
          onRetry={() => user.refetch()}
        />
      ) : null}
      {unknown ? (
        <EmptyState title="No such user yet">
          Catalyst has no traits and no events for this user id. It appears here
          after the first <code className="font-mono">track</code> or{' '}
          <code className="font-mono">identify</code> call that names it.
        </EmptyState>
      ) : null}
      {unknown && data.unsubscribed.length > 0 ? subscriptions : null}
      {data && !unknown ? (
        <>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[22rem_minmax(0,1fr)] xl:items-start">
            <div className="min-w-0 space-y-6">
              <section>
                <h2 className="text-base font-semibold">Traits</h2>
                <div className="mt-3">
                  {data.profile &&
                  Object.keys(data.profile.traits).length > 0 ? (
                    <JsonBlock value={data.profile.traits} />
                  ) : (
                    <p className="text-muted">
                      No traits yet. Send them with{' '}
                      <code className="font-mono">identify</code> or in{' '}
                      <code className="font-mono">traits</code> on a{' '}
                      <code className="font-mono">track</code> call.
                    </p>
                  )}
                </div>
              </section>
              {flowsOn ? (
                <InFlows productId={productId} userId={userId} />
              ) : null}
              {subscriptions}
              <AskAgent
                productId={productId}
                task={personTask(userId)}
                heading="h2"
              />
            </div>
            <Timeline productId={productId} userId={userId} />
          </div>
          <div className="flex flex-wrap items-start gap-2">
            <MergePerson productId={productId} userId={userId} />
            <DeleteUser productId={productId} userId={userId} />
          </div>
        </>
      ) : null}
    </section>
  )
}
