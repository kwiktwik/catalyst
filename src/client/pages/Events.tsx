import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Fragment, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { api, unwrap } from '../api'
import { Button, EmptyState, ErrorLine, formValue } from '../ui'
import { useProductId } from './Product'

export type EventItem = {
  event_id: string
  name: string
  user_id: string
  occurred_at: string
  received_at: string
  properties: Record<string, unknown>
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function userPath(productId: string, userId: string): string {
  return `/products/${productId}/users/${encodeURIComponent(userId)}`
}

export function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="overflow-x-auto rounded-md border border-[#ddd4c5] bg-white px-3 py-2 font-mono text-xs leading-relaxed">
      {JSON.stringify(value, null, 2)}
    </pre>
  )
}

function EventDetail({ event }: { event: EventItem }) {
  return (
    <dl className="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-2 text-sm">
      <dt className="text-[#6d6458]">event_id</dt>
      <dd className="font-mono break-all">{event.event_id}</dd>
      <dt className="text-[#6d6458]">Occurred at</dt>
      <dd className="font-mono">{event.occurred_at}</dd>
      <dt className="text-[#6d6458]">Received at</dt>
      <dd className="font-mono">{event.received_at}</dd>
      <dt className="text-[#6d6458]">Properties</dt>
      <dd className="min-w-0">
        <JsonBlock value={event.properties} />
      </dd>
    </dl>
  )
}

/** Time, event name and user id; a row opens to show the rest. */
export function EventsTable({
  productId,
  events,
}: {
  productId: string
  events: EventItem[]
}) {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <table className="w-full table-fixed border-collapse overflow-hidden rounded-lg border border-[#ddd4c5] bg-white/60 text-left text-sm">
      <thead className="border-b border-[#ddd4c5] text-[#6d6458]">
        <tr>
          <th className="w-48 px-4 py-2 font-medium">Received</th>
          <th className="px-4 py-2 font-medium">Event</th>
          <th className="px-4 py-2 font-medium">User id</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => {
          const isOpen = open === event.event_id
          return (
            <Fragment key={event.event_id}>
              <tr
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? null : event.event_id)}
                className="cursor-pointer border-t border-[#ddd4c5] hover:bg-[#e8e1d4]"
              >
                <td className="px-4 py-2 whitespace-nowrap">
                  {formatTime(event.received_at)}
                </td>
                <td className="truncate px-4 py-2 font-mono">{event.name}</td>
                <td className="truncate px-4 py-2 font-mono">
                  <Link
                    to={userPath(productId, event.user_id)}
                    onClick={(click) => click.stopPropagation()}
                    className="underline decoration-[#cfc6b8] underline-offset-2 hover:decoration-[#1c1915]"
                  >
                    {event.user_id}
                  </Link>
                </td>
              </tr>
              {isOpen ? (
                <tr className="bg-white">
                  <td colSpan={3} className="px-4 py-4">
                    <EventDetail event={event} />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

/** What the empty screen shows: a call that works once the key is filled in. */
function FirstEvent({ productId }: { productId: string }) {
  const [copied, setCopied] = useState(false)
  const command = [
    `curl -X POST ${window.location.origin}/v1/track \\`,
    '  -H "Authorization: Bearer YOUR_WRITE_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"event": "signed_up", "user_id": "u_1", "event_id": "signed_up:u_1"}'`,
  ].join('\n')
  return (
    <EmptyState
      title="No events yet"
      action={
        <div className="mx-auto max-w-2xl text-left">
          <pre className="overflow-x-auto rounded-md bg-[#1c1915] px-4 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
            {command}
          </pre>
          <p className="mt-3 text-sm text-[#3f3830]">
            Build <code className="font-mono">event_id</code> from the fact
            itself, like{' '}
            <code className="font-mono">order_paid:&lt;order id&gt;</code>: the
            same <code className="font-mono">event_id</code> sent twice counts
            once, so a retry is safe.
          </p>
          <div className="mt-4 flex gap-3">
            <Button
              onClick={async () => {
                await navigator.clipboard.writeText(command)
                setCopied(true)
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Link
              to={`/products/${productId}/keys`}
              className="rounded-md border border-[#cfc6b8] px-4 py-2 text-sm font-medium hover:bg-[#e8e1d4]"
            >
              Get a write key
            </Link>
          </div>
        </div>
      }
    >
      Send one from your server with this call. Put your write key in place of{' '}
      <code className="font-mono text-sm">YOUR_WRITE_KEY</code>, then press
      Refresh.
    </EmptyState>
  )
}

function Filters({ productId }: { productId: string }) {
  const [params, setParams] = useSearchParams()
  const names = useQuery({
    queryKey: ['event-names', productId],
    queryFn: () =>
      unwrap(
        api.products[':id']['event-names'].$get({ param: { id: productId } }),
      ),
  })
  const name = params.get('name') ?? ''
  const userId = params.get('user_id') ?? ''
  return (
    <form
      key={`${name}\n${userId}`}
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        const next = new URLSearchParams()
        const nextName = formValue(event.currentTarget, 'name')
        const nextUser = formValue(event.currentTarget, 'user_id').trim()
        if (nextName) next.set('name', nextName)
        if (nextUser) next.set('user_id', nextUser)
        setParams(next)
      }}
    >
      <label className="text-sm">
        <span className="block font-medium text-[#3f3830]">Event</span>
        <select
          name="name"
          defaultValue={name}
          className="mt-1 rounded-md border border-[#cfc6b8] bg-white px-3 py-2"
        >
          <option value="">All events</option>
          {name && !names.data?.event_names.some((n) => n.name === name) ? (
            <option value={name}>{name}</option>
          ) : null}
          {names.data?.event_names.map((n) => (
            <option key={n.name} value={n.name}>
              {n.name}
            </option>
          ))}
        </select>
      </label>
      <label className="text-sm">
        <span className="block font-medium text-[#3f3830]">User id</span>
        <input
          name="user_id"
          defaultValue={userId}
          className="mt-1 rounded-md border border-[#cfc6b8] bg-white px-3 py-2 font-mono"
        />
      </label>
      <Button type="submit">Filter</Button>
      {name || userId ? (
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

export function EventsPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [params] = useSearchParams()
  const name = params.get('name') ?? ''
  const userId = params.get('user_id') ?? ''
  // Set by the Activity screen's link to the event behind a message.
  const eventId = params.get('event_id') ?? ''
  const filtered = name !== '' || userId !== '' || eventId !== ''
  const list = useInfiniteQuery({
    queryKey: ['events', productId, name, userId, eventId],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      unwrap(
        api.products[':id'].events.$get({
          param: { id: productId },
          query: {
            ...(pageParam ? { before: pageParam } : {}),
            ...(name ? { name } : {}),
            ...(userId ? { user_id: userId } : {}),
            ...(eventId ? { event_id: eventId } : {}),
          },
        }),
      ),
    getNextPageParam: (last) => last.next_before ?? undefined,
  })

  const events = list.data?.pages.flatMap((page) => page.events) ?? []
  const empty = list.data != null && events.length === 0

  return (
    <section>
      <div className="flex items-center justify-between">
        <h2 className="font-serif text-2xl">Events</h2>
        <Button
          variant="quiet"
          disabled={list.isFetching}
          onClick={() => {
            void list.refetch()
            void queryClient.invalidateQueries({
              queryKey: ['event-names', productId],
            })
          }}
        >
          {list.isFetching && !list.isFetchingNextPage
            ? 'Refreshing…'
            : 'Refresh'}
        </Button>
      </div>
      <div className="mt-6 space-y-6">
        {eventId ? (
          <p className="text-sm text-[#3f3830]">
            Showing event <span className="font-mono">{eventId}</span>.{' '}
            <Link
              to={`/products/${productId}/events`}
              className="underline underline-offset-2"
            >
              Show all events
            </Link>
          </p>
        ) : !empty || filtered ? (
          <Filters productId={productId} />
        ) : null}
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        {empty && !filtered ? <FirstEvent productId={productId} /> : null}
        {empty && filtered ? (
          <p className="text-[#3f3830]">No events match these filters.</p>
        ) : null}
        {events.length > 0 ? (
          <EventsTable productId={productId} events={events} />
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
