import type { ReactNode } from 'react'
import { cardLook } from './layout'

export type Column<Row> = {
  label: string
  cell: (row: Row) => ReactNode
  /** A width class for wide screens, like `md:w-40`. The rest share what is left. */
  width?: string
  /** Left out on a phone; the row's drawer still shows it. */
  wideOnly?: boolean
}

/**
 * The one table. With `onOpen` the first column is the button that opens a
 * row, and a click anywhere on the row does the same.
 */
export function Table<Row>({
  label,
  columns,
  rows,
  rowKey,
  onOpen: open,
  canOpen,
}: {
  /** What the table lists, for a screen reader. */
  label: string
  columns: Column<Row>[]
  rows: Row[]
  rowKey: (row: Row) => string
  onOpen?: (row: Row) => void
  /** Leaves out rows with nothing more to show. */
  canOpen?: (row: Row) => boolean
}) {
  const look = (column: Column<Row>) =>
    `px-4 py-3 ${column.wideOnly ? 'hidden md:table-cell' : ''}`
  return (
    <div className={`overflow-hidden ${cardLook}`}>
      <table
        aria-label={label}
        className="w-full table-fixed border-collapse text-left"
      >
        <thead className="border-b border-line text-xs text-muted">
          <tr>
            {columns.map((column) => (
              <th
                key={column.label}
                scope="col"
                className={`truncate font-medium ${column.width ?? ''} ${look(column)}`}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row) => {
            const onOpen = canOpen?.(row) === false ? undefined : open
            return (
              <tr
                key={rowKey(row)}
                className={`align-top ${onOpen ? 'cursor-pointer hover:bg-page' : ''}`}
                onClick={
                  onOpen &&
                  ((event) => {
                    // A link or button in the row does its own thing.
                    if ((event.target as Element).closest('a, button')) return
                    onOpen(row)
                  })
                }
              >
                {columns.map((column, index) => (
                  <td key={column.label} className={look(column)}>
                    {onOpen && index === 0 ? (
                      <button
                        type="button"
                        aria-haspopup="dialog"
                        onClick={() => onOpen(row)}
                        className="block max-w-full rounded-sm text-left font-medium [overflow-wrap:anywhere] hover:underline"
                      >
                        {column.cell(row)}
                      </button>
                    ) : (
                      column.cell(row)
                    )}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Label and value pairs, as in a drawer. */
export function Details({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-y-3">
      {children}
    </dl>
  )
}

/** One pair of `Details`. */
export function Detail({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  return (
    <div className="contents">
      <dt className="text-muted">{label}</dt>
      <dd className="mb-3 min-w-0 [overflow-wrap:anywhere] sm:mb-0">
        {children}
      </dd>
    </div>
  )
}
