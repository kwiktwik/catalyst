import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  buildSetupPrompt,
  buildTrackCurl,
  nextAgentKeyName,
} from '../../worker/agent-prompt'
import { outcomeSentence, wholeEventSentence } from '../../worker/explain'
import { limits } from '../../worker/limits'
import type { Outcome } from '../../worker/pipeline/outcomes'
import { eventTask } from '../agent-block'
import { AskAgent } from '../agent-key'
import { api, live, unwrap } from '../api'
import { flowPath } from '../flows/model'
import { HeldList, useLiveList } from '../live-list'
import { type Status, statusLabels } from '../message-drawer'
import { messagePath, personPath } from '../paths'
import { rulePath } from '../rules/model'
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
import { productKey, useFlowsOn, useProductId } from './Product'

export type EventItem = {
  event_id: string
  name: string
  user_id: string
  occurred_at: string
  received_at: string
  properties: Record<string, unknown>
  /** Sent from Home, not from an app. */
  sample: boolean
  /** `null`: not recorded. Empty: no rule or flow listened. */
  outcomes: OutcomeItem[] | null
}

type OutcomeItem = Outcome & {
  rule_name?: string | null
  flow_name?: string | null
  deliveries?: { id: string; status: Status }[]
  delivery?: { id: string; status: Status } | null
}

export function JsonBlock({ value }: { value: unknown }) {
  return <ValueBlock>{JSON.stringify(value, null, 2)}</ValueBlock>
}

/** One line per rule and flow that listened: whether it matched, and if not, what stopped it. */
function WhatItDid({
  productId,
  event,
}: {
  productId: string
  event: EventItem
}) {
  const flowsOn = useFlowsOn()
  const { outcomes } = event
  const whole = wholeEventSentence(event)
  if (event.sample) return <p>{whole}</p>
  if (outcomes === null) return <p className="text-muted">{whole}</p>
  if (outcomes.length === 0) {
    return (
      <p>
        {whole}{' '}
        <Link
          to={`${rulePath(productId, 'new')}?event=${encodeURIComponent(event.name)}`}
          className={linkLook}
        >
          Create one
        </Link>
      </p>
    )
  }
  return (
    <ul aria-label="What this event did" className="space-y-2">
      {outcomes.map((item) => (
        <li
          key={
            'rule_id' in item
              ? item.rule_id
              : 'flow_id' in item
                ? item.flow_id
                : item.result
          }
        >
          {outcomeSentence(
            item,
            'rule_id' in item
              ? (item.rule_name ?? item.rule_id)
              : 'flow_id' in item
                ? (item.flow_name ?? item.flow_id)
                : '',
          )}{' '}
          {item.delivery ? (
            <Link
              to={messagePath(productId, item.delivery.id)}
              className={linkLook}
            >
              Message: {statusLabels[item.delivery.status].toLowerCase()}
            </Link>
          ) : item.result === 'condition_failed' && 'rule_id' in item ? (
            <Link to={rulePath(productId, item.rule_id)} className={linkLook}>
              Open rule
            </Link>
          ) : null}
          {/* A flow makes its messages one after the other. */}
          {item.deliveries?.map((delivery, index) => (
            <span key={delivery.id}>
              {index > 0 ? ', ' : null}
              <Link
                to={messagePath(productId, delivery.id)}
                className={linkLook}
              >
                Message {index + 1}:{' '}
                {statusLabels[delivery.status].toLowerCase()}
              </Link>
            </span>
          ))}
          {flowsOn && 'flow_id' in item && !item.deliveries?.length ? (
            <Link to={flowPath(productId, item.flow_id)} className={linkLook}>
              Open flow
            </Link>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

function PersonLink({
  productId,
  userId,
}: {
  productId: string
  userId: string
}) {
  return (
    <Link
      to={personPath(productId, userId)}
      className={`${linkLook} font-mono [overflow-wrap:anywhere]`}
    >
      {userId}
    </Link>
  )
}

/** An event's data, and what it did. */
export function EventDrawer({
  productId,
  event,
  onClose,
}: {
  productId: string
  event: EventItem
  onClose: () => void
}) {
  return (
    <Drawer
      title={<span className="font-mono">{event.name}</span>}
      onClose={onClose}
    >
      <Details>
        <Detail label="User id">
          <PersonLink productId={productId} userId={event.user_id} />
        </Detail>
        <Detail label="event_id">
          <span className="font-mono">{event.event_id}</span>
        </Detail>
        <Detail label="Occurred at">{event.occurred_at}</Detail>
        <Detail label="Received at">{event.received_at}</Detail>
        <Detail label="Properties">
          <JsonBlock value={event.properties} />
        </Detail>
      </Details>
      <section>
        <h3 className="font-semibold">What this event did</h3>
        <div className="mt-2 [overflow-wrap:anywhere]">
          <WhatItDid productId={productId} event={event} />
        </div>
      </section>
      <AskAgent productId={productId} task={eventTask(event)} />
    </Drawer>
  )
}

/** Event name, user id, properties preview and time; a row opens a drawer with the rest. */
function EventsTable({
  productId,
  events,
}: {
  productId: string
  events: EventItem[]
}) {
  // The event itself, so it stays open when newer ones push it off the list.
  const [opened, setOpened] = useState<EventItem | null>(null)
  const open =
    events.find((event) => event.event_id === opened?.event_id) ?? opened
  const columns: Column<EventItem>[] = [
    {
      label: 'Event',
      cell: (event) => (
        <>
          <span className="font-mono">{event.name}</span>
          {event.sample ? (
            <>
              {' '}
              <StatusBadge tone="idle">Sample</StatusBadge>
            </>
          ) : null}
        </>
      ),
    },
    {
      label: 'User id',
      cell: (event) => (
        <PersonLink productId={productId} userId={event.user_id} />
      ),
    },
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
        onOpen={setOpened}
      />
      {open ? (
        <EventDrawer
          productId={productId}
          event={open}
          onClose={() => setOpened(null)}
        />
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
          json: {
            name: nextAgentKeyName(keys.data?.keys ?? []),
            scope: 'full',
          },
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
  const list = useLiveList<EventItem>({
    queryKey: ['events', productId, name, userId, eventId],
    read: async (before) => {
      const page = await unwrap(
        api.products[':id'].events.$get({
          param: { id: productId },
          query: {
            ...(before ? { before } : {}),
            ...(name ? { name } : {}),
            ...(userId ? { user_id: userId } : {}),
            ...(eventId ? { event_id: eventId } : {}),
          },
        }),
      )
      return { rows: page.events, next: page.next_before }
    },
    sortedBy: ({ received_at, event_id }) => [received_at, event_id],
  })

  const [keyMade, setKeyMade] = useState(false)
  const events = list.data?.rows ?? []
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
      {list.error ? (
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
      <HeldList list={list} />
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
