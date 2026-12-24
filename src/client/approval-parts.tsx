import type { Field } from '../worker/channels/types'
import { limits } from '../worker/limits'
import type { ApprovalView } from './approvals'
import { type Difference, labelOf, valueText } from './differences'
import { type Column, cardLook, Detail, Details, Table } from './ui'

/** What the details of a rule and of a flow share on the approval page. */

export const card = `${cardLook} min-w-0 space-y-3 p-4 sm:p-6`

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

const differenceColumns: Column<Difference>[] = [
  {
    label: 'Field',
    width: 'w-24 md:w-40',
    cell: (row) => <span className="font-medium">{row.label}</span>,
  },
  {
    label: 'Live now',
    cell: (row) => (
      <span className="whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
        {row.before}
      </span>
    ),
  },
  {
    label: 'After',
    cell: (row) => (
      <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {row.after}
      </span>
    ),
  },
]

export function Differences({ rows }: { rows: Difference[] }) {
  return (
    <Table
      label="What changes"
      columns={differenceColumns}
      rows={rows}
      rowKey={(row) => row.label}
    />
  )
}

/** Whom a rule or flow reaches, from the events that came in so far. */
export function ReachLine({
  eventName,
  conditions,
  reach,
}: {
  eventName: string
  /** How many the event has to meet. */
  conditions: number
  reach: NonNullable<ApprovalView['rule']>['reach']
}) {
  return (
    <p className="[overflow-wrap:anywhere]">
      Starts on <span className="font-mono">{eventName}</span>:{' '}
      {plural(reach.arrived, 'event')} from{' '}
      {plural(reach.people, 'person', 'people')} in {limits.reachDays} days.
      {reach.tried > 0 && conditions > 0
        ? ` ${reach.matched} of the latest ${reach.tried} would match.`
        : ''}
    </p>
  )
}

/** A message as it is stored, field by field. */
export function MessageValues({
  message,
  fields,
}: {
  message: Record<string, unknown>
  fields: readonly Field[] | undefined
}) {
  return (
    <Details>
      {Object.entries(message).map(([key, value]) => (
        <Detail key={key} label={labelOf(fields, key)}>
          <span className="whitespace-pre-wrap">{valueText(value)}</span>
        </Detail>
      ))}
    </Details>
  )
}
