import { useInfiniteQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import { api, unwrap } from '../api'
import { personPath } from '../paths'
import {
  Button,
  ButtonLink,
  type Column,
  EmptyState,
  ErrorState,
  formatTime,
  linkLook,
  NoMatches,
  PageHeader,
  SearchField,
  SkeletonRows,
  Table,
} from '../ui'
import { useProductId } from './Product'

type Person = {
  user_id: string
  traits: Record<string, unknown>
  updated_at: string
}

/** Everyone the product told Catalyst about, last updated first. */
export function PeoplePage() {
  const productId = useProductId()
  const [params, setParams] = useSearchParams()
  const search = params.get('search') ?? ''
  const list = useInfiniteQuery({
    queryKey: ['people', productId, search],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      unwrap(
        api.products[':id'].users.$get({
          param: { id: productId },
          query: {
            ...(pageParam ? { before: pageParam } : {}),
            ...(search ? { search } : {}),
          },
        }),
      ),
    getNextPageParam: (last) => last.next_before ?? undefined,
    // The last list stays while the next search is read, but not another product's.
    placeholderData: (previous, query) =>
      query?.queryKey[1] === productId ? previous : undefined,
  })
  const people: Person[] = list.data?.pages.flatMap((page) => page.users) ?? []
  const traits = list.data?.pages[0]?.address_traits ?? []
  const empty =
    list.data != null && !list.isPlaceholderData && people.length === 0

  const columns: Column<Person>[] = [
    {
      label: 'User id',
      width: 'w-1/2 md:w-1/3',
      cell: (person) => (
        <Link
          to={personPath(productId, person.user_id)}
          className={`${linkLook} font-mono [overflow-wrap:anywhere]`}
        >
          {person.user_id}
        </Link>
      ),
    },
    {
      label: 'Traits',
      wideOnly: true,
      cell: (person) => (
        <p className="truncate font-mono text-xs text-muted">
          {Object.keys(person.traits).length > 0
            ? JSON.stringify(person.traits)
            : 'None'}
        </p>
      ),
    },
    {
      label: 'Last updated',
      width: 'md:w-44',
      cell: (person) => formatTime(person.updated_at),
    },
  ]
  const setSearch = (value: string) =>
    setParams(value ? { search: value } : {}, { replace: true })

  return (
    <section className="space-y-6">
      <PageHeader title="People">
        Everyone your app told Catalyst about, last updated first.
      </PageHeader>
      {search || people.length > 0 || list.isPlaceholderData ? (
        <SearchField
          label={`Start of a user id${traits.length > 0 ? `, or a whole ${traits.join(' or ')}` : ''}`}
          value={search}
          onSearch={setSearch}
          look="block w-full max-w-md"
        />
      ) : null}
      {list.isPending ? <SkeletonRows rows={5} /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {empty && !search ? (
        <EmptyState
          title="No people yet"
          action={
            <ButtonLink to={`/products/${productId}/home`} variant="primary">
              Connect your app
            </ButtonLink>
          }
        >
          A person shows here after the first event or trait your app sends for
          them.
        </EmptyState>
      ) : null}
      {empty && search ? (
        <NoMatches onClear={() => setSearch('')}>
          Nobody matches "{search}".
        </NoMatches>
      ) : null}
      {people.length > 0 ? (
        <Table
          label="People"
          columns={columns}
          rows={people}
          rowKey={(person) => person.user_id}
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
    </section>
  )
}
