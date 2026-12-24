import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { limits } from '../../worker/limits'
import {
  buildSetupPrompt,
  buildTrackCurl,
  nextAgentKeyName,
} from '../agent-prompt'
import { api, live, unwrap } from '../api'
import {
  Button,
  ButtonLink,
  CodeBlock,
  type Column,
  CopyButton,
  copyToClipboard,
  Detail,
  Details,
  Drawer,
  EmptyState,
  ErrorLine,
  ErrorState,
  errorFor,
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
  ValueBlock,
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

export function personPath(productId: string, userId: string): string {
  return `/products/${productId}/people/${encodeURIComponent(userId)}`
}

export function JsonBlock({ value }: { value: unknown }) {
  return <ValueBlock>{JSON.stringify(value, null, 2)}</ValueBlock>
}

/** Event name, user id, properties preview and time; a row opens a drawer with the rest. */
export function EventsTable({
  productId,
  events,
  onePerson,
}: {
  productId: string
  events: EventItem[]
  /** Every event is the same person's, on that person's page. */
  onePerson?: boolean
}) {
  // The event itself, so it stays open when newer ones push it off the list.
  const [open, setOpen] = useState<EventItem | null>(null)
  const personLink = (event: EventItem) => (
    <Link
      to={personPath(productId, event.user_id)}
      className={`${linkLook} font-mono [overflow-wrap:anywhere]`}
    >
      {event.user_id}
    </Link>
  )
  const columns: Column<EventItem>[] = [
    {
      label: 'Event',
      cell: (event) => <span className="font-mono">{event.name}</span>,
    },
    ...(onePerson ? [] : [{ label: 'User id', cell: personLink }]),
    {
      label: 'Properties',
      wideOnly: true,
      cell: (event) => (
        <p className="truncate font-mono text-xs text-muted">
          {Object.keys(event.properties).length > 0
            ? JSON.stringify(event.properties)
            : 'None'}
        </p>
      ),
    },
    {
      label: 'Received',
      width: 'w-28 md:w-44',
      cell: (event) => formatTime(event.received_at),
    },
  ]
  return (
    <>
      <Table
        label="Events"
        columns={columns}
        rows={events}
        rowKey={(event) => event.event_id}
        onOpen={setOpen}
      />
      {open ? (
        <Drawer
          title={<span className="font-mono">{open.name}</span>}
          onClose={() => setOpen(null)}
        >
          <Details>
            <Detail label="User id">{personLink(open)}</Detail>
            <Detail label="event_id">
              <span className="font-mono">{open.event_id}</span>
            </Detail>
            <Detail label="Occurred at">{open.occurred_at}</Detail>
            <Detail label="Received at">{open.received_at}</Detail>
            <Detail label="Properties">
              <JsonBlock value={open.properties} />
            </Detail>
          </Details>
        </Drawer>
      ) : null}
    </>
  )
}

/** Empty screen: one-click key + complete agent prompt, then one call to send by hand. */
function FirstEvent({
  productId,
  arrived,
  onKey,
}: {
  productId: string
  /** Events are here, and this stays for the key it shows only once. */
  arrived: boolean
  onKey: () => void
}) {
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
      onKey()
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
      title={arrived ? 'Your new write key' : 'No events yet'}
      action={
        <div className="grid grid-cols-1 gap-6 text-left xl:grid-cols-2">
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">For your agent</h3>
              {freshKey ? (
                <StatusBadge tone="good">
                  {autoCopied ? 'Key embedded & copied' : 'Key embedded'}
                </StatusBadge>
              ) : null}
            </div>
            <CodeBlock label="Prompt for your agent" tall>
              {guide}
            </CodeBlock>
            <ErrorLine message={errorFor(createAndCopy.error, null)} />
            <div className="flex flex-wrap gap-2">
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
              <ButtonLink to={`/products/${productId}/settings/keys`}>
                Manage keys
              </ButtonLink>
            </div>
          </div>
          <div className="min-w-0 space-y-3">
            <h3 className="font-semibold">Or send one yourself</h3>
            <CodeBlock label="Command to send an event">{command}</CodeBlock>
            <p className="text-muted">
              Build <code className="font-mono">event_id</code> from the fact
              itself, like{' '}
              <code className="font-mono">order_paid:&lt;order id&gt;</code>:
              the same <code className="font-mono">event_id</code> sent twice
              counts once, so a retry is safe.
            </p>
            <CopyButton text={command} label="Copy call" variant="quiet" />
          </div>
        </div>
      }
    >
      {arrived
        ? 'It is embedded in the prompt below and is not shown again once you leave this screen.'
        : freshKey
          ? 'Your new write key is embedded below. Paste the prompt into your coding agent. The first event shows here by itself.'
          : 'Create a write key and copy one ready-to-paste prompt for your coding agent. The first event shows here by itself.'}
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
    ...live,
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
      <label className="w-full sm:w-52">
        <span className={labelLook}>Event</span>
        <select name="name" defaultValue={name} className={inputLook}>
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
      <label className="w-full sm:w-52">
        <span className={labelLook}>User id</span>
        <input
          name="user_id"
          defaultValue={userId}
          className={`${inputLook} font-mono`}
        />
      </label>
      <Button type="submit" variant="quiet">
        Filter
      </Button>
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
  const [params, setParams] = useSearchParams()
  const name = params.get('name') ?? ''
  const userId = params.get('user_id') ?? ''
  // Set by the Messages screen's link to the event behind a message.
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
    ...live,
  })

  const [keyMade, setKeyMade] = useState(false)
  const events = list.data?.pages.flatMap((page) => page.events) ?? []
  const empty = list.data != null && events.length === 0

  return (
    <section className="space-y-6">
      <PageHeader title="Events">
        What your app told Catalyst, newest first.
      </PageHeader>
      {eventId ? (
        <p>
          Showing event{' '}
          <span className="font-mono [overflow-wrap:anywhere]">{eventId}</span>.{' '}
          <Link to={`/products/${productId}/events`} className={linkLook}>
            Show all events
          </Link>
        </p>
      ) : filtered || events.length > 0 ? (
        <Filters productId={productId} />
      ) : null}
      {list.isPending ? <SkeletonRows rows={5} /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {empty && filtered ? (
        <NoMatches onClear={() => setParams(new URLSearchParams())}>
          No events match these filters.
        </NoMatches>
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
      {(empty && !filtered) || keyMade ? (
        <FirstEvent
          productId={productId}
          arrived={!empty || filtered}
          onKey={() => setKeyMade(true)}
        />
      ) : null}
    </section>
  )
}
