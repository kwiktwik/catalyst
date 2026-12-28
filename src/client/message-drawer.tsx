import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import {
  deliveryFix,
  deliverySentence,
  type ExplainedDelivery,
  isOver,
  notSentAgainSentence,
  placePath,
} from '../worker/explain'
import { messageTask } from './agent-block'
import { AskAgent } from './agent-key'
import { api, live, unwrap } from './api'
import { kindWords } from './differences'
import { flowStepPath } from './flows/model'
import { useFlowsOn } from './pages/Product'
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
  /** Of the rule or flow it is from. */
  rule_id: string
  rule_name: string | null
  flow_step_id: string | null
  event_id: string
  user_id: string
  channel_id: string
  channel_name: string | null
  to_address: string | null
  transactional: boolean
  rendered: Record<string, unknown> | null
  provider_message_id: string | null
  route_label: string | null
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
  if (delivery.status === 'failed' && delivery.bounced_at) return 'Bounced'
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
      {delivery.transactional ? (
        <span className="ml-2 text-xs text-muted">Transactional</span>
      ) : null}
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

/** Why it stands where it does, and the one thing to do about it. */
function WhyAndFix({
  productId,
  delivery,
}: {
  productId: string
  delivery: Delivery
}) {
  const flowsOn = useFlowsOn()
  const fix = deliveryFix(delivery)
  // With flows switched off there is no screen of one.
  const link =
    delivery.flow_id !== null &&
    !flowsOn &&
    (fix?.link?.place === 'flow' || fix?.link?.place === 'new_flow')
      ? null
      : fix?.link
  return (
    <>
      <MessageBadge delivery={delivery} />
      <Details>
        <Detail label="Why">{deliverySentence(delivery, formatTime)}</Detail>
        {fix ? (
          <Detail label="Fix">
            <p>{fix.text}</p>
            {isOver(delivery) ? (
              <p className="mt-1 text-muted">{notSentAgainSentence}</p>
            ) : null}
            {link ? (
              <div className="mt-2">
                <ButtonLink
                  to={`/products/${productId}/${placePath(link.place, delivery)}`}
                >
                  {link.label}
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
  const flowsOn = useFlowsOn()
  const { flow_id: flowId, flow_step_id: stepId } = delivery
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
      <Detail label={flowId === null ? 'Rule' : 'Flow'}>
        {delivery.rule_deleted ? (
          `${delivery.rule_name ?? delivery.rule_id} (deleted)`
        ) : flowId !== null && !flowsOn ? (
          delivery.rule_name
        ) : (
          <Link
            to={
              flowId === null
                ? rulePath(productId, delivery.rule_id)
                : flowStepPath(productId, flowId, stepId)
            }
            className={linkLook}
          >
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
      {delivery.transactional ? (
        <Detail label="Kind of message">{kindWords(true)}</Detail>
      ) : null}
      <Detail label="Address">{delivery.to_address ?? none}</Detail>
      <Detail label="Provider's id">
        {delivery.provider_message_id ?? none}
      </Detail>
      {delivery.route_label ? (
        <Detail label="Sent through">{delivery.route_label}</Detail>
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
      {delivery ? (
        <>
          <AskAgent productId={productId} task={messageTask(delivery)} />
          <Facts productId={productId} delivery={delivery} />
        </>
      ) : null}
    </Drawer>
  )
}
