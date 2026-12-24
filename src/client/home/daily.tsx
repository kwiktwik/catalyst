import { Link, useNavigate } from 'react-router'
import { limits } from '../../worker/limits'
import type { Delivery } from '../message-drawer'
import { messageColumns } from '../message-list'
import { fromHome, messagePath } from '../paths'
import { ButtonLink, cardLook, linkLook, StatusBadge, Table } from '../ui'
import type { Problem, Status } from './model'

/** What Home shows of a product that sends: what needs a person, the week in numbers, the latest messages. */

export function NeedsAttention({
  productId,
  problems,
}: {
  productId: string
  problems: Problem[]
}) {
  return (
    <section aria-labelledby="needs-attention" className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 id="needs-attention" className="text-base font-semibold">
          Needs attention
        </h2>
        <StatusBadge tone={problems.length > 0 ? 'bad' : 'good'}>
          {problems.length}
        </StatusBadge>
      </div>
      {problems.length === 0 ? (
        <p className="text-muted">
          Nothing. Your channels work, and so does what sends through them.
        </p>
      ) : (
        <ul className={`${cardLook} divide-y divide-line`}>
          {problems.map((problem) => (
            <li
              key={`${problem.code} ${problem.id}`}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <p className="flex min-w-0 flex-1 basis-60 items-start gap-3">
                <span
                  aria-hidden="true"
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-bad"
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {problem.text}
                </span>
              </p>
              <ButtonLink
                to={`/products/${productId}/${problem.action.path}`}
                state={fromHome}
              >
                {problem.action.label}
              </ButtonLink>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function Totals({
  productId,
  totals,
}: {
  productId: string
  totals: Status['totals']
}) {
  const days = limits.totalsMs / 86_400_000
  return (
    <section aria-labelledby="totals" className="space-y-3">
      <h2 id="totals" className="text-base font-semibold">
        Last {days} days
      </h2>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {(
          [
            ['Sent', totals.sent, 'sent'],
            // The provider's report on sent messages, not a status of its own.
            ['Delivered', totals.delivered, null],
            ['Skipped', totals.skipped, 'skipped'],
            ['Failed', totals.failed, 'failed'],
          ] as const
        ).map(([label, count, status]) => (
          <div key={label} className={`${cardLook} px-4 py-3`}>
            <dt className="text-muted">{label}</dt>
            <dd className="text-title font-semibold tabular-nums">
              {status ? (
                <Link
                  to={`${messagePath(productId)}?status=${status}`}
                  className="hover:underline"
                >
                  {count.toLocaleString()}
                </Link>
              ) : (
                count.toLocaleString()
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export function LatestMessages({
  productId,
  messages,
}: {
  productId: string
  messages: Delivery[]
}) {
  const navigate = useNavigate()
  if (messages.length === 0) return null
  return (
    <section aria-labelledby="latest-messages" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="latest-messages" className="text-base font-semibold">
          Latest messages
        </h2>
        <Link to={messagePath(productId)} className={linkLook}>
          All messages
        </Link>
      </div>
      <Table
        label="Latest messages"
        columns={messageColumns}
        rows={messages}
        rowKey={(delivery) => delivery.id}
        onOpen={(delivery) => navigate(messagePath(productId, delivery.id))}
      />
    </section>
  )
}
