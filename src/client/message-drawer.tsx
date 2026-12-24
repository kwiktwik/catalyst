import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import {
  deliveryFix,
  deliverySentence,
  type ExplainedDelivery,
  type Place,
} from '../worker/explain'
import { api, live, unwrap } from './api'
import { personPath } from './paths'
import { rulePath } from './rules/model'
import {
  ButtonLink,
  Detail,
  Details,
  Drawer,
  ErrorState,
  formatTime,
  linkLook,
  SkeletonRows,
  StatusBadge,
  type Tone,
  ValueBlock,
} from './ui'

/** One message: what the Messages list and a person's timeline show of it, and its drawer. */

export type Delivery = ExplainedDelivery & {
  id: string
  rule_id: string
  rule_name: string | null
  event_id: string
  user_id: string
  channel_id: string
  channel_name: string | null
  to_address: string | null
  rendered: Record<string, unknown> | null
  provider_message_id: string | null
  sent_at: string | null
  created_at: string
}

export type Status = Delivery['status']

export const statusLabels: Record<Status, string> = {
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

/** A sent one reads `Sent` until the provider reports more. */
function statusLabel(delivery: Delivery): string {
  if (delivery.status !== 'sent') return statusLabels[delivery.status]
  if (delivery.read_at) return 'Read'
  return delivery.delivered_at ? 'Delivered' : 'Sent'
}

export function MessageBadge({ delivery }: { delivery: Delivery }) {
  return (
    <StatusBadge tone={statusTones[delivery.status]}>
      {statusLabel(delivery)}
    </StatusBadge>
  )
}

/** The status in one word and, under it, the sentence for why. */
export function MessageStatus({ delivery }: { delivery: Delivery }) {
  return (
    <>
      <MessageBadge delivery={delivery} />
      <p className="mt-1 text-muted [overflow-wrap:anywhere]">
        {deliverySentence(delivery, formatTime)}
      </p>
    </>
  )
}

/** The first line of text in a rendered message, or `null` when it was never rendered. */
export function firstLine(
  rendered: Record<string, unknown> | null,
): string | null {
  for (const value of Object.values(rendered ?? {})) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim().split('\n')[0] ?? null
    }
  }
  return null
}

function fixPath(productId: string, delivery: Delivery, place: Place): string {
  switch (place) {
    case 'rule':
      return rulePath(productId, delivery.rule_id)
    case 'new_rule':
      return rulePath(productId, 'new')
    case 'channel':
      return `/products/${productId}/channels/${delivery.channel_id}/edit`
    case 'person':
      return personPath(productId, delivery.user_id)
  }
}

/** Why it stands where it does, and the one thing to do about it. */
function WhyAndFix({
  productId,
  delivery,
}: {
  productId: string
  delivery: Delivery
}) {
  const fix = deliveryFix(delivery)
  const over = delivery.status === 'skipped' || delivery.status === 'failed'
  return (
    <>
      <MessageBadge delivery={delivery} />
      <Details>
        <Detail label="Why">{deliverySentence(delivery, formatTime)}</Detail>
        {fix ? (
          <Detail label="Fix">
            <p>{fix.text}</p>
            {over ? (
              <p className="mt-1 text-muted">
                This message is not sent again. A change counts from the next
                event on.
              </p>
            ) : null}
            {fix.link ? (
              <div className="mt-2">
                <ButtonLink to={fixPath(productId, delivery, fix.link.place)}>
                  {fix.link.label}
                </ButtonLink>
              </div>
            ) : null}
          </Detail>
        ) : null}
      </Details>
    </>
  )
}

const none = <span className="text-muted">None</span>

function Rendered({ message }: { message: Record<string, unknown> | null }) {
  const fields = Object.entries(message ?? {})
  if (fields.length === 0) {
    return <span className="text-muted">Not rendered</span>
  }
  return (
    <div className="space-y-2">
      {fields.map(([key, value]) => (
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
  )
}

function Facts({
  productId,
  delivery,
}: {
  productId: string
  delivery: Delivery
}) {
  // For a skip the detail is already in the sentence; the error line is for failures and retries.
  const error =
    delivery.status === 'failed' || delivery.status === 'scheduled'
      ? delivery.last_error
      : null
  return (
    <Details>
      <Detail label="Person">
        <Link
          to={personPath(productId, delivery.user_id)}
          className={`${linkLook} font-mono`}
        >
          {delivery.user_id}
        </Link>
      </Detail>
      <Detail label="Rule">
        {delivery.rule_deleted ? (
          `${delivery.rule_name ?? delivery.rule_id} (deleted)`
        ) : (
          <Link to={rulePath(productId, delivery.rule_id)} className={linkLook}>
            {delivery.rule_name}
          </Link>
        )}
      </Detail>
      <Detail label="Channel">
        {delivery.channel_name ?? 'Removed channel'}
      </Detail>
      <Detail label="Message">
        <Rendered message={delivery.rendered} />
      </Detail>
      <Detail label="Address">{delivery.to_address ?? none}</Detail>
      <Detail label="Provider's id">
        {delivery.provider_message_id ?? none}
      </Detail>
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
      <Detail label="Message id">
        <span className="font-mono text-xs">{delivery.id}</span>
      </Detail>
    </Details>
  )
}

/** Everything about one message, read by itself, so it stays open and current whatever list is behind it. */
export function MessageDrawer({
  productId,
  deliveryId,
  listed,
  onClose,
}: {
  productId: string
  deliveryId: string
  /** The row it was opened from, shown until the rest is read. */
  listed?: Delivery
  onClose: () => void
}) {
  const read = useQuery({
    queryKey: ['delivery', productId, deliveryId],
    queryFn: () =>
      unwrap(
        api.products[':id'].deliveries[':deliveryId'].$get({
          param: { id: productId, deliveryId },
        }),
      ),
    ...live,
  })
  const delivery: Delivery | undefined = read.data?.delivery ?? listed
  return (
    <Drawer
      title={
        delivery
          ? `${delivery.rule_name ?? delivery.rule_id} → ${delivery.user_id}`
          : 'Message'
      }
      onClose={onClose}
    >
      {delivery ? (
        <WhyAndFix productId={productId} delivery={delivery} />
      ) : null}
      {read.data ? (
        <section>
          <h3 className="font-semibold">What happened</h3>
          <ol
            aria-label="What happened"
            className="mt-2 space-y-1 border-l-2 border-line pl-4"
          >
            {read.data.steps.map((step) => (
              <li
                key={`${step.at} ${step.text}`}
                className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-4"
              >
                <time dateTime={step.at} className="text-muted">
                  {formatTime(step.at)}
                </time>
                <span className="[overflow-wrap:anywhere]">{step.text}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : read.isError ? (
        <ErrorState
          message={read.error.message}
          onRetry={() => read.refetch()}
        />
      ) : (
        <SkeletonRows />
      )}
      {delivery ? <Facts productId={productId} delivery={delivery} /> : null}
    </Drawer>
  )
}
