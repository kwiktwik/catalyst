import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Fragment, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { limits } from '../../worker/limits'
import { buildSetupPrompt, buildTrackCurl } from '../agent-prompt'
import { api, unwrap } from '../api'
import {
  Button,
  CopyButton,
  copyToClipboard,
  EmptyState,
  ErrorLine,
  errorFor,
  formValue,
  nextAgentKeyName,
} from '../ui'
import { productKey, useProductId } from './Product'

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

/** Time, event name, properties preview and user id; a row opens to show the rest. */
export function EventsTable({
  productId,
  events,
}: {
  productId: string
  events: EventItem[]
}) {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <div className="overflow-x-auto rounded-xl border border-[#ddd4c5] bg-white/70">
      <table className="w-full table-fixed border-collapse text-left text-sm">
        <thead className="border-b border-[#ddd4c5] text-[#6d6458]">
          <tr>
            <th className="w-48 px-4 py-2.5 font-medium">Received</th>
            <th className="w-56 px-4 py-2.5 font-medium">Event</th>
            <th className="hidden px-4 py-2.5 font-medium xl:table-cell">
              Properties
            </th>
            <th className="w-48 px-4 py-2.5 font-medium">User id</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => {
            const isOpen = open === event.event_id
            const propsCount = Object.keys(event.properties).length
            return (
              <Fragment key={event.event_id}>
                <tr
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? null : event.event_id)}
                  className="cursor-pointer border-t border-[#ddd4c5] hover:bg-[#e8e1d4]"
                >
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    {formatTime(event.received_at)}
                  </td>
                  <td className="truncate px-4 py-2.5 font-mono">
                    {event.name}
                  </td>
                  <td className="hidden truncate px-4 py-2.5 font-mono text-xs text-[#6d6458] xl:table-cell">
                    {propsCount > 0 ? JSON.stringify(event.properties) : '—'}
                  </td>
                  <td className="truncate px-4 py-2.5 font-mono">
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
                    <td colSpan={4} className="px-4 py-4">
                      <EventDetail event={event} />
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

/** Empty screen: one-click key + complete agent prompt, then one call to send by hand. */
function FirstEvent({ productId }: { productId: string }) {
  const queryClient = useQueryClient()
  const [freshKey, setFreshKey] = useState<string | null>(null)
  const [autoCopied, setAutoCopied] = useState(false)

  const product = useQuery({
    queryKey: productKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].$get({ param: { id: productId } })),
  })
  const keys = useQuery({
    queryKey: ['keys', productId],
    queryFn: () =>
      unwrap(api.products[':id'].keys.$get({ param: { id: productId } })),
  })
  const channels = useQuery({
    queryKey: ['channels', productId],
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const kinds = useQuery({
    queryKey: ['channel-kinds'],
    queryFn: () => unwrap(api['channel-kinds'].$get()),
  })
  const rules = useQuery({
    queryKey: ['rules', productId],
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })

  const origin = window.location.origin
  const activeKeyCount = (keys.data?.keys ?? []).filter(
    (key) => !key.revoked_at,
  ).length
  const atKeyLimit = activeKeyCount >= limits.activeWriteKeysPerProduct
  const guide = buildSetupPrompt({
    origin,
    productId,
    productName: product.data?.product.name,
    writeKey: freshKey,
    channels: channels.data?.channels ?? [],
    channelKinds: kinds.data?.kinds ?? [],
    rules: rules.data?.rules ?? [],
  })
  const command = buildTrackCurl(origin, freshKey)

  const createAndCopy = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: { name: nextAgentKeyName(keys.data?.keys ?? []) },
        }),
      ),
    onSuccess: async ({ secret }) => {
      setFreshKey(secret)
      const fullPrompt = buildSetupPrompt({
        origin,
        productId,
        productName: product.data?.product.name,
        writeKey: secret,
        channels: channels.data?.channels ?? [],
        channelKinds: kinds.data?.kinds ?? [],
        rules: rules.data?.rules ?? [],
      })
      setAutoCopied(await copyToClipboard(fullPrompt))
      await queryClient.invalidateQueries({ queryKey: ['keys', productId] })
    },
  })

  return (
    <EmptyState
      title="No events yet"
      action={
        <div className="grid gap-6 text-left xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] xl:items-start">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">For your agent</p>
              {freshKey ? (
                <span className="rounded-full bg-[#dcebdc] px-2.5 py-0.5 text-xs font-medium text-[#2f6b3a]">
                  {autoCopied ? 'Key embedded & copied' : 'Key embedded'}
                </span>
              ) : null}
            </div>
            <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-[#1c1915] px-4 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
              {guide}
            </pre>
            <ErrorLine message={errorFor(createAndCopy.error, null)} />
            <div className="mt-4 flex flex-wrap gap-3">
              {freshKey ? (
                <CopyButton text={guide} label="Copy prompt" />
              ) : (
                <>
                  <Button
                    disabled={atKeyLimit || createAndCopy.isPending}
                    onClick={() => createAndCopy.mutate()}
                  >
                    {createAndCopy.isPending
                      ? 'Creating…'
                      : 'Create key & copy prompt'}
                  </Button>
                  <CopyButton
                    text={guide}
                    label="Copy prompt"
                    variant="quiet"
                  />
                </>
              )}
              <Link
                to={`/products/${productId}/keys`}
                className="rounded-md border border-[#cfc6b8] px-4 py-2 text-sm font-medium hover:bg-[#e8e1d4]"
              >
                Manage keys
              </Link>
            </div>
          </div>
          <div>
            <p className="text-sm font-medium">Or send one yourself</p>
            <pre className="mt-2 overflow-x-auto rounded-md bg-[#1c1915] px-4 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
              {command}
            </pre>
            <p className="mt-3 text-sm text-[#3f3830]">
              Build <code className="font-mono">event_id</code> from the fact
              itself, like{' '}
              <code className="font-mono">order_paid:&lt;order id&gt;</code>:
              the same <code className="font-mono">event_id</code> sent twice
              counts once, so a retry is safe.
            </p>
            <div className="mt-4">
              <CopyButton text={command} label="Copy call" variant="quiet" />
            </div>
          </div>
        </div>
      }
    >
      {freshKey
        ? 'Your new write key is embedded below. Paste the prompt into your coding agent, then press Refresh.'
        : 'Create a write key and copy one ready-to-paste prompt for your coding agent, then press Refresh.'}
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
