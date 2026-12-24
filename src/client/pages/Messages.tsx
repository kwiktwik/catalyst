import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { limits } from '../../worker/limits'
import { api, unwrap } from '../api'
import {
  Button,
  ButtonLink,
  type Column,
  Detail,
  Details,
  Drawer,
  EmptyState,
  ErrorState,
  formatTime,
  formValue,
  inputLook,
  labelLook,
  linkLook,
  NoMatches,
  PageHeader,
  SkeletonRows,
  StatusBadge,
  Table,
  type Tone,
  ValueBlock,
} from '../ui'
import { personPath } from './Events'
import { useProductId } from './Product'
import { rulesKey } from './Rules'

/** The Messages screen: every delivery, newest first, with its status and one plain sentence for why. */

type Status = 'scheduled' | 'queued' | 'sending' | 'sent' | 'skipped' | 'failed'

type Delivery = {
  id: string
  rule_id: string
  rule_name: string | null
  event_id: string
  user_id: string
  channel_id: string
  channel_name: string | null
  channel_kind_label: string | null
  status: Status
  reason: string | null
  attempts: number
  to_address: string | null
  rendered: Record<string, unknown> | null
  provider_message_id: string | null
  last_error: string | null
  due_at: string | null
  sent_at: string | null
  delivered_at: string | null
  read_at: string | null
  created_at: string
}

const statusLabels: Record<Status, string> = {
  scheduled: 'Scheduled',
  queued: 'Queued',
  sending: 'Sending',
  sent: 'Sent',
  skipped: 'Skipped',
  failed: 'Failed',
}

const statusTones: Record<Status, Tone> = {
  scheduled: 'idle',
  queued: 'idle',
  sending: 'idle',
  sent: 'good',
  skipped: 'warn',
  failed: 'bad',
}

/** `Sent` until the provider reports more. */
function statusLabel(delivery: Delivery): string {
  if (delivery.status !== 'sent') return statusLabels[delivery.status]
  if (delivery.read_at) return 'Read'
  return delivery.delivered_at ? 'Delivered' : 'Sent'
}

/** Attempts a delivery gets before it ends `failed: retries_exhausted`. */
const sendAttempts = limits.sendAttempts

/**
 * One sentence per reason in PRD section 5. `last_error` names the variable
 * for `missing_variable`, the trait for `no_address` and the medium for
 * `unsubscribed`. A reason that is not a code is the channel's own sentence, shown as it is.
 */
export function reasonSentence(delivery: Delivery): string {
  const detail = delivery.last_error
  switch (delivery.reason) {
    case 'rule_off':
      return 'The rule was turned off or deleted before the message went out.'
    case 'channel_removed':
      return 'The channel was removed before the message went out.'
    case 'unless_event_happened':
      return 'The user did the rule\'s "unless" event after this one, so nothing was sent.'
    case 'no_address':
      return detail
        ? `This user has no ${detail} (the trait "${detail}" is not set).`
        : 'This user has no address for this channel.'
    case 'unsubscribed':
      return detail
        ? `This person unsubscribed from ${detail}.`
        : 'This person unsubscribed from messages of this kind.'
    case 'missing_variable':
      return detail
        ? `The message uses {{ ${detail} }}, this user has no value for it, and it has no default.`
        : 'The message uses a variable this user has no value for.'
    case 'invalid_address':
      return "The provider says the user's address is not valid."
    case 'provider_rejected':
      return 'The provider refused the message.'
    case 'provider_unavailable':
      return 'The provider could not be reached.'
    case 'retries_exhausted':
      return 'Every retry failed, so Catalyst stopped trying.'
    case 'outcome_unknown':
      return 'Catalyst could not tell whether the provider got the message, so it did not send it again.'
    case null:
      break
    default:
      return delivery.reason
  }
  switch (delivery.status) {
    case 'sent':
      if (delivery.read_at) return `Read at ${formatTime(delivery.read_at)}.`
      if (delivery.delivered_at) {
        return `Delivered at ${formatTime(delivery.delivered_at)}.`
      }
      return 'The provider accepted the message.'
    case 'scheduled': {
      if (!delivery.due_at) return 'Waiting for its time to send.'
      const at = formatTime(delivery.due_at)
      if (delivery.attempts === 0) return `Scheduled for ${at}.`
      const next = `Retrying at ${at}, attempt ${delivery.attempts + 1} of ${sendAttempts}.`
      return delivery.last_error
        ? `${next} Last error: ${delivery.last_error}`
        : next
    }
    case 'queued':
    case 'sending':
      return 'Being sent now.'
    default:
      return ''
  }
}

const none = <span className="text-muted">None</span>

/** Everything about one message. */
function MessageDetail({
  productId,
  delivery,
}: {
  productId: string
  delivery: Delivery
}) {
  const rendered = Object.entries(delivery.rendered ?? {})
  // For a skip the detail is already in the sentence; the error line is for failures and retries.
  const error =
    delivery.status === 'failed' || delivery.status === 'scheduled'
      ? delivery.last_error
      : null
  const { due_at, sent_at, delivered_at, read_at } = delivery
  return (
    <>
      <div className="space-y-2">
        <StatusBadge tone={statusTones[delivery.status]}>
          {statusLabel(delivery)}
        </StatusBadge>
        <p className="[overflow-wrap:anywhere]">{reasonSentence(delivery)}</p>
      </div>
      <Details>
        <Detail label="Person">
          <Link
            to={personPath(productId, delivery.user_id)}
            className={`${linkLook} font-mono`}
          >
            {delivery.user_id}
          </Link>
        </Detail>
        <Detail label="Rule">{delivery.rule_name ?? delivery.rule_id}</Detail>
        <Detail label="Channel">
          {delivery.channel_name ?? 'Removed channel'}
        </Detail>
        <Detail label="Message">
          {rendered.length > 0 ? (
            <div className="space-y-2">
              {rendered.map(([key, value]) => (
                <div key={key}>
                  <p className="font-mono text-xs text-muted">{key}</p>
                  <ValueBlock>
                    {Array.isArray(value)
                      ? value.join('\n')
                      : typeof value === 'string'
                        ? value
                        : JSON.stringify(value)}
                  </ValueBlock>
                </div>
              ))}
            </div>
          ) : (
            <span className="text-muted">Not rendered</span>
          )}
        </Detail>
        <Detail label="Address">{delivery.to_address ?? none}</Detail>
        <Detail label="Provider's id">
          {delivery.provider_message_id ?? none}
        </Detail>
        <Detail label="Created">{formatTime(delivery.created_at)}</Detail>
        {sent_at ? <Detail label="Sent">{formatTime(sent_at)}</Detail> : null}
        {delivered_at ? (
          <Detail label="Delivered">{formatTime(delivered_at)}</Detail>
        ) : null}
        {read_at ? <Detail label="Read">{formatTime(read_at)}</Detail> : null}
        {delivery.status === 'scheduled' && due_at ? (
          <Detail label="Due">{formatTime(due_at)}</Detail>
        ) : null}
        <Detail label="Error">
          {error ? (
            <span className="font-mono text-xs whitespace-pre-wrap text-bad">
              {error}
            </span>
          ) : (
            none
          )}
        </Detail>
        <Detail label="Attempts">{delivery.attempts}</Detail>
        <Detail label="Event">
          <Link
            to={`/products/${productId}/events?event_id=${encodeURIComponent(delivery.event_id)}`}
            className={`${linkLook} font-mono`}
          >
            {delivery.event_id}
          </Link>
        </Detail>
        <Detail label="Delivery id">
          <span className="font-mono text-xs">{delivery.id}</span>
        </Detail>
      </Details>
    </>
  )
}

const columns: Column<Delivery>[] = [
  {
    label: 'Person',
    width: 'w-2/5 md:w-1/5',
    cell: (delivery) => <span className="font-mono">{delivery.user_id}</span>,
  },
  {
    label: 'Rule',
    wideOnly: true,
    width: 'md:w-1/5',
    cell: (delivery) => (
      <span className="break-words">
        {delivery.rule_name ?? delivery.rule_id}
      </span>
    ),
  },
  {
    label: 'Channel',
    wideOnly: true,
    width: 'md:w-36',
    cell: (delivery) => (
      <span className="break-words">
        {delivery.channel_name ?? 'Removed channel'}
      </span>
    ),
  },
  {
    label: 'Status',
    cell: (delivery) => (
      <>
        <StatusBadge tone={statusTones[delivery.status]}>
          {statusLabel(delivery)}
        </StatusBadge>
        <p className="mt-1 text-muted [overflow-wrap:anywhere]">
          {reasonSentence(delivery)}
        </p>
      </>
    ),
  },
  {
    label: 'Time',
    wideOnly: true,
    width: 'md:w-44',
    cell: (delivery) => formatTime(delivery.created_at),
  },
]

function MessagesTable({
  productId,
  deliveries,
}: {
  productId: string
  deliveries: Delivery[]
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  const open = deliveries.find((delivery) => delivery.id === openId)
  return (
    <>
      <Table
        label="Messages"
        columns={columns}
        rows={deliveries}
        rowKey={(delivery) => delivery.id}
        onOpen={(delivery) => setOpenId(delivery.id)}
      />
      {open ? (
        <Drawer
          title={`${open.rule_name ?? open.rule_id} → ${open.user_id}`}
          onClose={() => setOpenId(null)}
        >
          <MessageDetail productId={productId} delivery={open} />
        </Drawer>
      ) : null}
    </>
  )
}

function Filters({ rules }: { rules: { id: string; name: string }[] }) {
  const [params, setParams] = useSearchParams()
  const status = params.get('status') ?? ''
  const ruleId = params.get('rule_id') ?? ''
  return (
    <form
      key={`${status}\n${ruleId}`}
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        const next = new URLSearchParams()
        const nextStatus = formValue(event.currentTarget, 'status')
        const nextRule = formValue(event.currentTarget, 'rule_id')
        if (nextStatus) next.set('status', nextStatus)
        if (nextRule) next.set('rule_id', nextRule)
        setParams(next)
      }}
    >
      <label className="w-full sm:w-52">
        <span className={labelLook}>Status</span>
        <select name="status" defaultValue={status} className={inputLook}>
          <option value="">All statuses</option>
          {(Object.keys(statusLabels) as Status[]).map((key) => (
            <option key={key} value={key}>
              {statusLabels[key]}
            </option>
          ))}
        </select>
      </label>
      <label className="w-full sm:w-52">
        <span className={labelLook}>Rule</span>
        <select name="rule_id" defaultValue={ruleId} className={inputLook}>
          <option value="">All rules</option>
          {ruleId && !rules.some((rule) => rule.id === ruleId) ? (
            <option value={ruleId}>A deleted rule</option>
          ) : null}
          {rules.map((rule) => (
            <option key={rule.id} value={rule.id}>
              {rule.name}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" variant="quiet">
        Filter
      </Button>
      {status || ruleId ? (
        <Button
          variant="quiet"
          onClick={() => setParams(new URLSearchParams())}
        >
          Clear
        </Button>
      ) : null}
    </form>
  )
}

export function MessagesPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const status = params.get('status') ?? ''
  const ruleId = params.get('rule_id') ?? ''
  const filtered = status !== '' || ruleId !== ''
  const rules = useQuery({
    queryKey: rulesKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })
  const list = useInfiniteQuery({
    queryKey: ['deliveries', productId, status, ruleId],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      unwrap(
        api.products[':id'].deliveries.$get({
          param: { id: productId },
          query: {
            ...(pageParam ? { before: pageParam } : {}),
            ...(status ? { status: status as Status } : {}),
            ...(ruleId ? { rule_id: ruleId } : {}),
          },
        }),
      ),
    getNextPageParam: (last) => last.next_before ?? undefined,
  })

  const deliveries: Delivery[] =
    list.data?.pages.flatMap((page) => page.deliveries) ?? []
  const empty = list.data != null && deliveries.length === 0

  return (
    <section className="space-y-6">
      <PageHeader
        title="Messages"
        actions={
          <Button
            variant="quiet"
            disabled={list.isFetching}
            onClick={() => {
              void list.refetch()
              void queryClient.invalidateQueries({
                queryKey: rulesKey(productId),
              })
            }}
          >
            {list.isFetching && !list.isFetchingNextPage
              ? 'Refreshing…'
              : 'Refresh'}
          </Button>
        }
      >
        Every message your rules made, newest first, and why it went out or did
        not.
      </PageHeader>
      {filtered || deliveries.length > 0 ? (
        <Filters rules={rules.data?.rules ?? []} />
      ) : null}
      {list.isPending ? <SkeletonRows rows={5} /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {empty && !filtered ? (
        <EmptyState
          title="No messages yet"
          action={
            <ButtonLink to={`/products/${productId}/rules`} variant="primary">
              Go to Rules
            </ButtonLink>
          }
        >
          Each time an event matches one of your rules, its message shows here:
          sent, skipped with the reason, or failed with the provider's error.
        </EmptyState>
      ) : null}
      {empty && filtered ? (
        <NoMatches onClear={() => setParams(new URLSearchParams())}>
          No messages match these filters.
        </NoMatches>
      ) : null}
      {deliveries.length > 0 ? (
        <MessagesTable productId={productId} deliveries={deliveries} />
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
    </section>
  )
}
