import { type Delivery, firstLine, MessageStatus } from './message-drawer'
import { type Column, formatTime } from './ui'

/** The columns of a list of messages, on Messages and on Home. */
export const messageColumns: Column<Delivery>[] = [
  {
    label: 'Person',
    width: 'w-2/5 md:w-1/6',
    cell: (delivery) => <span className="font-mono">{delivery.user_id}</span>,
  },
  {
    label: 'Message',
    wideOnly: true,
    width: 'md:w-1/5',
    cell: (delivery) => (
      <p className="truncate">
        {firstLine(delivery.rendered) ?? (
          <span className="text-muted">Not rendered</span>
        )}
      </p>
    ),
  },
  {
    label: 'From',
    wideOnly: true,
    width: 'md:w-1/6',
    cell: (delivery) => (
      <span className="break-words">
        {delivery.rule_name ?? delivery.rule_id}
      </span>
    ),
  },
  {
    label: 'Status',
    cell: (delivery) => <MessageStatus delivery={delivery} />,
  },
  {
    label: 'Time',
    wideOnly: true,
    width: 'md:w-40',
    cell: (delivery) => formatTime(delivery.created_at),
  },
]
