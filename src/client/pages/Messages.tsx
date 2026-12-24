import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import {
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router'
import { api, live, unwrap } from '../api'
import {
  type Delivery,
  firstLine,
  MessageDrawer,
  MessageStatus,
  type Status,
  statusLabels,
} from '../message-drawer'
import { messagePath } from '../paths'
import { rulesQuery } from '../rules/model'
import {
  Button,
  ButtonLink,
  type Column,
  EmptyState,
  ErrorState,
  formatTime,
  inputLook,
  labelLook,
  NoMatches,
  PageHeader,
  SearchField,
  SkeletonRows,
  Table,
} from '../ui'
import { useProductId } from './Product'

/**
 * The Messages screen: every delivery, newest first, with its status and one
 * plain sentence for why. `/messages/:deliveryId` is the same list with that
 * message open, so a message has a link of its own.
 */

const columns: Column<Delivery>[] = [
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

const filterKeys = ['user_id', 'status', 'rule_id', 'from', 'to'] as const

type FilterKey = (typeof filterKeys)[number]

type FilterValues = Record<FilterKey, string>

/** The filters, kept in the address. Each applies as soon as it is chosen. */
function useFilters() {
  const [params, setParams] = useSearchParams()
  const values = Object.fromEntries(
    filterKeys.map((key) => [key, params.get(key) ?? '']),
  ) as FilterValues
  return {
    values,
    filtered: filterKeys.some((key) => values[key] !== ''),
    set: (key: FilterKey, value: string) =>
      setParams(
        (current) => {
          const next = new URLSearchParams(current)
          if (value) next.set(key, value)
          else next.delete(key)
          return next
        },
        { preventScrollReset: true },
      ),
    clear: () => setParams(new URLSearchParams()),
  }
}

/** The start of a chosen day where the reader is, `daysLater` days on; `undefined` when none is chosen. */
function dayStart(day: string, daysLater = 0): string | undefined {
  const date = new Date(`${day}T00:00`)
  date.setDate(date.getDate() + daysLater)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function Filters({
  rules,
  filters: { values, filtered, set, clear },
}: {
  rules: { id: string; name: string }[]
  filters: ReturnType<typeof useFilters>
}) {
  const { status, rule_id: ruleId } = values
  return (
    <div className="flex flex-wrap items-end gap-3">
      <SearchField
        label="Person"
        value={values.user_id}
        onSearch={(value) => set('user_id', value)}
      />
      <label className="w-full sm:w-40">
        <span className={labelLook}>Status</span>
        <select
          name="status"
          value={status}
          onChange={(event) => set('status', event.target.value)}
          className={inputLook}
        >
          <option value="">All statuses</option>
          {(Object.keys(statusLabels) as Status[]).map((key) => (
            <option key={key} value={key}>
              {statusLabels[key]}
            </option>
          ))}
        </select>
      </label>
      <label className="w-full sm:w-52">
        <span className={labelLook}>Rule</span>
        <select
          name="rule_id"
          value={ruleId}
          onChange={(event) => set('rule_id', event.target.value)}
          className={inputLook}
        >
          <option value="">All rules</option>
          {ruleId && !rules.some((rule) => rule.id === ruleId) ? (
            <option value={ruleId}>A deleted rule</option>
          ) : null}
          {rules.map((rule) => (
            <option key={rule.id} value={rule.id}>
              {rule.name}
            </option>
          ))}
        </select>
      </label>
      {(['from', 'to'] as const).map((key) => (
        <label key={key} className="w-full sm:w-40">
          <span className={labelLook}>
            {key === 'from' ? 'From date' : 'To date'}
          </span>
          <input
            type="date"
            value={values[key]}
            onChange={(event) => set(key, event.target.value)}
            className={inputLook}
          />
        </label>
      ))}
      {filtered ? (
        <Button variant="quiet" onClick={clear}>
          Clear
        </Button>
      ) : null}
    </div>
  )
}

/** The message the address names, over the list. */
function OpenMessage({
  productId,
  deliveries,
}: {
  productId: string
  deliveries: Delivery[]
}) {
  const { deliveryId } = useParams()
  const { search, state } = useLocation()
  const navigate = useNavigate()
  if (!deliveryId) return null
  return (
    <MessageDrawer
      key={deliveryId}
      productId={productId}
      deliveryId={deliveryId}
      listed={deliveries.find((delivery) => delivery.id === deliveryId)}
      onClose={() => {
        // Opened from the list: back to it, where it was. Else the list takes its place.
        if ((state as { fromList?: boolean } | null)?.fromList) navigate(-1)
        else navigate(messagePath(productId) + search, { replace: true })
      }}
    />
  )
}

export function MessagesPage() {
  const productId = useProductId()
  const navigate = useNavigate()
  const { search } = useLocation()
  const filters = useFilters()
  const { values, filtered } = filters
  const rules = useQuery(rulesQuery(productId))
  const list = useInfiniteQuery({
    queryKey: ['deliveries', productId, values],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const query = {
        before: pageParam,
        status: values.status as Status | '',
        rule_id: values.rule_id,
        user_id: values.user_id,
        from: dayStart(values.from),
        // The whole last day counts.
        to: dayStart(values.to, 1),
      }
      return unwrap(
        api.products[':id'].deliveries.$get({
          param: { id: productId },
          query: Object.fromEntries(
            Object.entries(query).filter(([, value]) => value),
          ),
        }),
      )
    },
    getNextPageParam: (last) => last.next_before ?? undefined,
    // The last list stays while the next filter is read, but not another product's.
    placeholderData: (previous, query) =>
      query?.queryKey[1] === productId ? previous : undefined,
    ...live,
  })

  const deliveries: Delivery[] =
    list.data?.pages.flatMap((page) => page.deliveries) ?? []
  const empty =
    list.data != null && !list.isPlaceholderData && deliveries.length === 0

  return (
    <section className="space-y-6">
      <PageHeader title="Messages">
        Every message your rules made, newest first, and why it went out or did
        not.
      </PageHeader>
      {filtered || deliveries.length > 0 || list.isPlaceholderData ? (
        <Filters rules={rules.data?.rules ?? []} filters={filters} />
      ) : null}
      {list.isPending ? <SkeletonRows rows={5} /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {empty && !filtered ? (
        <EmptyState
          title="No messages yet"
          action={
            <ButtonLink to={`/products/${productId}/rules`} variant="primary">
              Go to Rules
            </ButtonLink>
          }
        >
          Each time an event matches one of your rules, its message shows here:
          sent, skipped with the reason, or failed with the provider's error.
        </EmptyState>
      ) : null}
      {empty && filtered ? (
        <NoMatches onClear={filters.clear}>
          No messages match these filters.
        </NoMatches>
      ) : null}
      {deliveries.length > 0 ? (
        <Table
          label="Messages"
          columns={columns}
          rows={deliveries}
          rowKey={(delivery) => delivery.id}
          onOpen={(delivery) =>
            navigate(messagePath(productId, delivery.id) + search, {
              state: { fromList: true },
              preventScrollReset: true,
            })
          }
        />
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
      <OpenMessage productId={productId} deliveries={deliveries} />
    </section>
  )
}
