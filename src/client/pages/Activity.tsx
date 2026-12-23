import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Fragment, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { limits } from '../../worker/limits'
import { api, unwrap } from '../api'
import { Button, EmptyState, ErrorLine, formValue } from '../ui'
import { formatTime, userPath } from './Events'
import { useProductId } from './Product'
import { rulesKey } from './Rules'

/** The Activity screen: every delivery, newest first, with its status and one plain sentence for why. */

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

const statusLooks: Record<Status, string> = {
  scheduled: 'bg-[#e8e1d4] text-[#3f3830]',
  queued: 'bg-[#e8e1d4] text-[#3f3830]',
  sending: 'bg-[#e8e1d4] text-[#3f3830]',
  sent: 'bg-[#dcebdc] text-[#2f6b3a]',
  skipped: 'bg-[#f3e8c8] text-[#7a5a12]',
  failed: 'bg-[#f6dcd5] text-[#a8321f]',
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

function Detail({
  productId,
  delivery,
}: {
  productId: string
  delivery: Delivery
}) {
  const rendered = delivery.rendered
  // For a skip the detail is already in the sentence; the error line is for failures and retries.
  const error =
    delivery.status === 'failed' || delivery.status === 'scheduled'
      ? delivery.last_error
      : null
  return (
    <dl className="grid grid-cols-[9rem_1fr] gap-x-4 gap-y-2 text-sm">
      <dt className="text-[#6d6458]">Message</dt>
      <dd className="min-w-0">
        {rendered && Object.keys(rendered).length > 0 ? (
          <div className="space-y-2">
            {Object.entries(rendered).map(([key, value]) => (
              <div key={key}>
                <p className="font-mono text-xs text-[#6d6458]">{key}</p>
                <pre className="overflow-x-auto rounded-md border border-[#ddd4c5] bg-white px-3 py-2 font-mono text-xs whitespace-pre-wrap">
                  {Array.isArray(value)
                    ? value.join('\n')
                    : typeof value === 'string'
                      ? value
                      : JSON.stringify(value)}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <span className="text-[#6d6458]">Not rendered</span>
        )}
      </dd>
      <dt className="text-[#6d6458]">Address</dt>
      <dd className="font-mono break-all">
        {delivery.to_address ?? (
          <span className="font-sans text-[#6d6458]">None</span>
        )}
      </dd>
      <dt className="text-[#6d6458]">Provider's id</dt>
      <dd className="font-mono break-all">
        {delivery.provider_message_id ?? (
          <span className="font-sans text-[#6d6458]">None</span>
        )}
      </dd>
      {(
        [
          ['Sent', delivery.sent_at],
          ['Delivered', delivery.delivered_at],
          ['Read', delivery.read_at],
        ] as const
      ).map(([label, at]) =>
        at ? (
          <Fragment key={label}>
            <dt className="text-[#6d6458]">{label}</dt>
            <dd>{formatTime(at)}</dd>
          </Fragment>
        ) : null,
      )}
      <dt className="text-[#6d6458]">Error</dt>
      <dd className="min-w-0">
        {error ? (
          <pre className="overflow-x-auto font-mono text-xs whitespace-pre-wrap text-[#a8321f]">
            {error}
          </pre>
        ) : (
          <span className="text-[#6d6458]">None</span>
        )}
      </dd>
      <dt className="text-[#6d6458]">Attempts</dt>
      <dd>{delivery.attempts}</dd>
      {delivery.status === 'scheduled' && delivery.due_at ? (
        <>
          <dt className="text-[#6d6458]">Due</dt>
          <dd>{formatTime(delivery.due_at)}</dd>
        </>
      ) : null}
      <dt className="text-[#6d6458]">Event</dt>
      <dd className="font-mono break-all">
        <Link
          to={`/products/${productId}/events?event_id=${encodeURIComponent(delivery.event_id)}`}
          className="underline decoration-[#cfc6b8] underline-offset-2 hover:decoration-[#1c1915]"
        >
          {delivery.event_id}
        </Link>
      </dd>
      <dt className="text-[#6d6458]">Delivery id</dt>
      <dd className="font-mono break-all text-xs">{delivery.id}</dd>
    </dl>
  )
}

function ActivityTable({
  productId,
  deliveries,
}: {
  productId: string
  deliveries: Delivery[]
}) {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <div className="overflow-x-auto rounded-xl border border-[#ddd4c5] bg-white/70">
      <table className="w-full table-fixed border-collapse text-left text-sm">
        <thead className="border-b border-[#ddd4c5] text-[#6d6458]">
          <tr>
            <th className="w-48 px-4 py-2.5 font-medium">Time</th>
            <th className="px-4 py-2.5 font-medium">Rule</th>
            <th className="px-4 py-2.5 font-medium">User</th>
            <th className="px-4 py-2.5 font-medium">Channel</th>
            <th className="w-32 px-4 py-2.5 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {deliveries.map((delivery) => {
            const isOpen = open === delivery.id
            const sentence = reasonSentence(delivery)
            return (
              <Fragment key={delivery.id}>
                <tr
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? null : delivery.id)}
                  className="cursor-pointer border-t border-[#ddd4c5] align-top hover:bg-[#e8e1d4]"
                >
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    {formatTime(delivery.created_at)}
                  </td>
                  <td className="truncate px-4 py-2.5 font-medium">
                    {delivery.rule_name ?? delivery.rule_id}
                  </td>
                  <td className="truncate px-4 py-2.5 font-mono">
                    <Link
                      to={userPath(productId, delivery.user_id)}
                      onClick={(click) => click.stopPropagation()}
                      className="underline decoration-[#cfc6b8] underline-offset-2 hover:decoration-[#1c1915]"
                    >
                      {delivery.user_id}
                    </Link>
                  </td>
                  <td className="truncate px-4 py-2.5">
                    {delivery.channel_name ?? 'Removed channel'}
                  </td>
                  <td className="px-4 py-2.5">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${statusLooks[delivery.status]}`}
                    >
                      {statusLabel(delivery)}
                    </span>
                  </td>
                </tr>
                {sentence ? (
                  <tr
                    onClick={() => setOpen(isOpen ? null : delivery.id)}
                    className="cursor-pointer hover:bg-[#e8e1d4]"
                  >
                    <td />
                    <td colSpan={4} className="px-4 pb-2.5 text-[#3f3830]">
                      {sentence}
                    </td>
                  </tr>
                ) : null}
                {isOpen ? (
                  <tr className="bg-white">
                    <td colSpan={5} className="px-4 py-4">
                      <Detail productId={productId} delivery={delivery} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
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
      <label className="text-sm">
        <span className="block font-medium text-[#3f3830]">Status</span>
        <select
          name="status"
          defaultValue={status}
          className="mt-1 rounded-md border border-[#cfc6b8] bg-white px-3 py-2"
        >
          <option value="">All statuses</option>
          {(Object.keys(statusLabels) as Status[]).map((key) => (
            <option key={key} value={key}>
              {statusLabels[key]}
            </option>
          ))}
        </select>
      </label>
      <label className="text-sm">
        <span className="block font-medium text-[#3f3830]">Rule</span>
        <select
          name="rule_id"
          defaultValue={ruleId}
          className="mt-1 rounded-md border border-[#cfc6b8] bg-white px-3 py-2"
        >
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
      <Button type="submit">Filter</Button>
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

export function ActivityPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [params] = useSearchParams()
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
    <section>
      <div className="flex items-center justify-between">
        <h2 className="font-serif text-2xl">Activity</h2>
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
      </div>
      <div className="mt-6 space-y-6">
        {!empty || filtered ? (
          <Filters rules={rules.data?.rules ?? []} />
        ) : null}
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        {empty && !filtered ? (
          <EmptyState
            title="No messages yet"
            action={
              <Link
                to={`/products/${productId}/rules`}
                className="rounded-md border border-[#cfc6b8] px-4 py-2 text-sm font-medium hover:bg-[#e8e1d4]"
              >
                Go to Rules
              </Link>
            }
          >
            Each time an event matches one of your rules, its message shows
            here: sent, skipped with the reason, or failed with the provider's
            error.
          </EmptyState>
        ) : null}
        {empty && filtered ? (
          <p className="text-[#3f3830]">No messages match these filters.</p>
        ) : null}
        {deliveries.length > 0 ? (
          <ActivityTable productId={productId} deliveries={deliveries} />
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
    </section>
  )
}
