import {
  hashKey,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useRef } from 'react'
import { live } from './api'
import { Button, Callout } from './ui'

/**
 * A long list that stays current without reading all of it again
 * (docs/SCREENS.md, "Lists that update by themselves").
 */

/** What every list endpoint gives at a time. */
const rowsPerPage = 50
/** Pages one update reads to reach the rows it knows, after a long time away. */
const catchUpPages = 5
/** Rows that updates may add to a list someone paged through, so an open tab does not grow for days. */
const roomForNew = 500

type Page<Row> = {
  rows: Row[]
  /** The cursor of the rows after these; `null` when there are none. */
  next: string | null
}

type List<Row> = Page<Row> & {
  /** Pages the reader asked for. */
  pages: number
  /** Too much is new to put above these rows. They stay, and the reader is told. */
  held: boolean
}

/** The time a row is sorted by, and its id: the two halves of the endpoint's cursor. */
type Place = [time: number, id: string]

function placeOf(cursor: string): Place {
  const dot = cursor.indexOf('.')
  return [Number(cursor.slice(0, dot)), cursor.slice(dot + 1)]
}

export function useLiveList<Row>({
  queryKey,
  read,
  sortedBy,
  soonestFirst = false,
  keepFrom,
}: {
  queryKey: QueryKey
  /** One page: the first for `''`, else the one after that cursor. */
  read: (cursor: string) => Promise<Page<Row>>
  /** The time and the id the endpoint sorts by. */
  sortedBy: (row: Row) => [time: string, id: string]
  /** The earliest time on top, not the latest. */
  soonestFirst?: boolean
  /** Whether the list of this other key stays while a new one is first read. */
  keepFrom?: (key: QueryKey) => boolean
}) {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const latest = () => client.getQueryData<List<Row>>(queryKey)

  const cursorOf = (row: Row) => {
    const [time, id] = sortedBy(row)
    return `${Date.parse(time)}.${id}`
  }
  /** Whether `a` comes later in the list than `b`. */
  const isAfter = (a: string, b: string) => {
    const [aTime, aId] = placeOf(a)
    const [bTime, bId] = placeOf(b)
    if (aTime === bTime && aId === bId) return false
    const higher = aTime === bTime ? aId > bId : aTime > bTime
    return higher === soonestFirst
  }

  /**
   * The list with `page` in it, which is all there is now after `from` (`null`:
   * from the top) and up to `page.next`. So a row that is no longer there goes.
   */
  const put = (
    list: List<Row>,
    from: string | null,
    page: Page<Row>,
  ): List<Row> => {
    const { next } = page
    const fresh = new Set(page.rows.map((row) => sortedBy(row)[1]))
    const kept = list.rows.filter((row) => !fresh.has(sortedBy(row)[1]))
    const above =
      from === null ? [] : kept.filter((row) => !isAfter(cursorOf(row), from))
    const below =
      next === null ? [] : kept.filter((row) => isAfter(cursorOf(row), next))
    return {
      ...list,
      rows: [...above, ...page.rows, ...below],
      next: below.length > 0 ? list.next : next,
    }
  }

  /** Rows between the end of `head` and the first one of `list` that nobody has read. */
  const leavesGap = (list: List<Row>, head: Page<Row>) => {
    const [first] = list.rows
    return (
      first !== undefined &&
      head.next !== null &&
      isAfter(cursorOf(first), head.next)
    )
  }

  const readHead = async () => {
    let head = await read('')
    for (let page = 1; page < catchUpPages; page++) {
      const list = latest()
      if (!list || list.pages === 1 || !leavesGap(list, head)) break
      const more = await read(head.next ?? '')
      head = { rows: [...head.rows, ...more.rows], next: more.next }
    }
    return head
  }

  const withHead = (list: List<Row>, head: Page<Row>): List<Row> => {
    // Nothing to lose: the reader is on the first page.
    if (list.pages === 1) return { ...list, ...head }
    if (leavesGap(list, head)) return { ...list, held: true }
    const merged = put(list, null, head)
    const most = list.pages * rowsPerPage + roomForNew
    return merged.rows.length > most ? { ...list, held: true } : merged
  }

  /** The rows below the first page, one page every other update, from the top to the end and again. */
  const round = useRef({ hash, turn: 0, from: null as string | null })
  const nextOfRound = (list: List<Row> | undefined): string | null => {
    if (round.current.hash !== hash) {
      round.current = { hash, turn: 0, from: null }
    }
    if (!list || list.pages === 1) return null
    round.current.turn += 1
    if (!list.held && round.current.turn % 2 === 1) return null
    const last = list.rows.at(-1)
    const { from } = round.current
    if (last && from !== null && isAfter(cursorOf(last), from)) return from
    // Held, the first page is no longer read by itself.
    const start = list.rows[list.held ? 0 : rowsPerPage - 1]
    return start && start !== last ? cursorOf(start) : null
  }
  /** Read again, a page may reach past what the reader has loaded. */
  const upTo = (end: string | null, page: Page<Row>): Page<Row> => {
    if (end === null) return page
    const rows = page.rows.filter((row) => !isAfter(cursorOf(row), end))
    return rows.length === page.rows.length ? page : { rows, next: end }
  }

  const query = useQuery({
    queryKey,
    queryFn: async (): Promise<List<Row>> => {
      const known = latest()
      const from = nextOfRound(known)
      const [head, again] = await Promise.all([
        known?.held ? null : readHead(),
        from === null ? null : read(from),
      ])
      // As it is now: "Older" may have added rows meanwhile.
      let list = latest() ?? { rows: [], next: null, pages: 1, held: false }
      if (head) list = withHead(list, head)
      if (from !== null && again) {
        list = put(list, from, upTo(list.next, again))
        if (round.current.hash === hash) round.current.from = again.next
      }
      return list
    },
    placeholderData: (previous: List<Row> | undefined, before) =>
      before && keepFrom?.(before.queryKey) ? previous : undefined,
    ...live,
  })

  const older = useMutation({
    // `read` comes along: while this waits, the reader may choose another filter.
    mutationFn: (asked: {
      key: QueryKey
      read: (cursor: string) => Promise<Page<Row>>
      next: string
    }) => asked.read(asked.next),
    // From now on an update adds to the first page and drops nothing from its end.
    onMutate: ({ key }) => {
      client.setQueryData<List<Row>>(
        key,
        (list) => list && { ...list, pages: list.pages + 1 },
      )
    },
    onSuccess: (page, { key, next }) => {
      client.setQueryData<List<Row>>(key, (list) =>
        // Started again meanwhile, the list no longer reaches this page.
        !list || (list.next !== null && isAfter(next, list.next))
          ? list
          : put(list, next, page),
      )
    },
  })
  const asked =
    older.variables && hashKey(older.variables.key) === hash
      ? older.variables
      : null
  const olderError = asked ? older.error : null
  const next = query.isPlaceholderData ? null : (query.data?.next ?? null)

  return {
    data: query.data,
    isPending: query.isPending,
    isPlaceholderData: query.isPlaceholderData,
    error: query.error ?? olderError,
    refetch: () => {
      if (asked && olderError) older.mutate(asked)
      if (query.error || !olderError) void query.refetch()
    },
    hasNextPage: next !== null,
    isFetchingNextPage: asked !== null && older.isPending,
    fetchNextPage: () => {
      if (next !== null) older.mutate({ key: queryKey, read, next })
    },
    held: query.data?.held === true && !query.isPlaceholderData,
    startAgain: () => client.resetQueries({ queryKey, exact: true }),
  }
}

/** Above the rows of a list that is `held`. It stays in sight: the reader may be far down. */
export function HeldList({
  list: { held, startAgain },
}: {
  list: { held: boolean; startAgain: () => void }
}) {
  if (!held) return null
  return (
    <div className="sticky top-16 z-10">
      <Callout
        tone="warn"
        role="status"
        action={
          <Button variant="quiet" onClick={startAgain}>
            Show the latest
          </Button>
        }
      >
        A lot is new since you opened this list. It stays as it is until you
        start again from the top.
      </Callout>
    </div>
  )
}
