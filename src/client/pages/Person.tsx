import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { api, unwrap } from '../api'
import {
  Button,
  cardLook,
  EmptyState,
  ErrorLine,
  ErrorState,
  formatTime,
  linkLook,
  PageHeader,
  SkeletonRows,
  useConfirm,
  useToast,
} from '../ui'
import { EventsTable, JsonBlock } from './Events'
import { useProductId } from './Product'

type Suppression = {
  medium: string
  source: 'link' | 'api' | 'dashboard' | 'reply'
  created_at: string
}

const sourceWords: Record<Suppression['source'], string> = {
  link: 'with the link in a message',
  api: 'through the API',
  dashboard: 'on the dashboard',
  reply: 'by replying to a message',
}

function MediumRow({
  productId,
  userId,
  medium,
  suppression,
  hasSwitch,
}: {
  productId: string
  userId: string
  medium: string
  suppression: Suppression | undefined
  hasSwitch: boolean
}) {
  const queryClient = useQueryClient()
  const change = useMutation({
    mutationFn: async () => {
      const route = api.products[':id'].users[':userId'].suppressions[':medium']
      const param = {
        id: productId,
        userId: encodeURIComponent(userId),
        medium,
      }
      return suppression
        ? unwrap(route.$delete({ param }))
        : unwrap(route.$post({ param }))
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ['user', productId, userId] }),
  })
  const on = suppression === undefined
  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="font-medium">{medium}</p>
          <p className="text-muted">
            {suppression
              ? `Unsubscribed ${formatTime(suppression.created_at)}, ${sourceWords[suppression.source]}`
              : 'Gets messages'}
          </p>
        </div>
        {hasSwitch ? (
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={`Gets ${medium} messages`}
            disabled={change.isPending}
            onClick={() => change.mutate()}
            className={`relative h-6 w-11 shrink-0 rounded-full disabled:opacity-50 ${on ? 'bg-accent' : 'bg-line-strong'}`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-card transition-transform ${on ? 'translate-x-5' : ''}`}
            />
          </button>
        ) : null}
      </div>
      <ErrorLine message={change.error?.message} />
    </li>
  )
}

/** Each medium the person can be reached on, with a switch, and any other they unsubscribed from. */
function Subscriptions({
  productId,
  userId,
  mediums,
  suppressions,
}: {
  productId: string
  userId: string
  mediums: string[]
  suppressions: Suppression[]
}) {
  const all = [
    ...new Set([...mediums, ...suppressions.map((row) => row.medium)]),
  ]
  return (
    <section>
      <h2 className="text-base font-semibold">Subscriptions</h2>
      <p className="mt-1 text-muted">
        On: this person gets messages there. Turn a switch off to stop them all.
      </p>
      <ul className={`${cardLook} mt-3 divide-y divide-line`}>
        {all.map((medium) => (
          <MediumRow
            key={medium}
            productId={productId}
            userId={userId}
            medium={medium}
            suppression={suppressions.find((row) => row.medium === medium)}
            hasSwitch={mediums.includes(medium)}
          />
        ))}
      </ul>
    </section>
  )
}

/** Removes the user after a confirm; the page then shows the empty state. */
function DeleteUser({
  productId,
  userId,
}: {
  productId: string
  userId: string
}) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const remove = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].$delete({
          param: { id: productId, userId: encodeURIComponent(userId) },
        }),
      ),
    onSuccess: () => {
      toast('User deleted')
      return queryClient.invalidateQueries({
        queryKey: ['user', productId, userId],
      })
    },
  })
  const ask = async () => {
    const yes = await confirm({
      title: `Delete "${userId}"?`,
      body: 'Their traits, events and messages are removed for good, and messages still waiting are not sent. Unsubscribes are kept.',
      confirm: 'Delete',
    })
    if (yes) remove.mutate()
  }
  return (
    <div>
      <Button variant="quiet" disabled={remove.isPending} onClick={ask}>
        Delete this user
      </Button>
      <ErrorLine message={remove.error?.message} />
    </div>
  )
}

/** One person: traits and subscriptions, then that person's latest 50 events. */
export function PersonPage() {
  const productId = useProductId()
  const userId = useParams().userId ?? ''
  const user = useQuery({
    queryKey: ['user', productId, userId],
    queryFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].$get({
          // `hc` puts the value in the path as it is, so `?` or `#` in an id would cut it.
          param: { id: productId, userId: encodeURIComponent(userId) },
        }),
      ),
  })
  const data = user.data
  const unknown =
    data != null && data.profile == null && data.events.length === 0
  const subscriptions = data ? (
    <Subscriptions
      productId={productId}
      userId={userId}
      mediums={data.mediums}
      suppressions={data.unsubscribed}
    />
  ) : null

  return (
    <section className="space-y-6">
      <div className="space-y-2">
        <Link to={`/products/${productId}/events`} className={linkLook}>
          ← Events
        </Link>
        <PageHeader
          title={userId}
          mono
          actions={
            <Button
              variant="quiet"
              disabled={user.isFetching}
              onClick={() => user.refetch()}
            >
              {user.isFetching ? 'Refreshing…' : 'Refresh'}
            </Button>
          }
        />
      </div>
      {user.isPending ? <SkeletonRows /> : null}
      {user.isError ? (
        <ErrorState
          message={user.error.message}
          onRetry={() => user.refetch()}
        />
      ) : null}
      {unknown ? (
        <EmptyState title="No such user yet">
          Catalyst has no traits and no events for this user id. It appears here
          after the first <code className="font-mono">track</code> or{' '}
          <code className="font-mono">identify</code> call that names it.
        </EmptyState>
      ) : null}
      {unknown && data.unsubscribed.length > 0 ? subscriptions : null}
      {data && !unknown ? (
        <>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[22rem_minmax(0,1fr)] xl:items-start">
            <div className="min-w-0 space-y-6">
              <section>
                <h2 className="text-base font-semibold">Traits</h2>
                <div className="mt-3">
                  {data.profile &&
                  Object.keys(data.profile.traits).length > 0 ? (
                    <JsonBlock value={data.profile.traits} />
                  ) : (
                    <p className="text-muted">
                      No traits yet. Send them with{' '}
                      <code className="font-mono">identify</code> or in{' '}
                      <code className="font-mono">traits</code> on a{' '}
                      <code className="font-mono">track</code> call.
                    </p>
                  )}
                </div>
              </section>
              {subscriptions}
            </div>
            <section className="min-w-0">
              <h2 className="text-base font-semibold">Latest events</h2>
              <div className="mt-3">
                {data.events.length > 0 ? (
                  <EventsTable
                    productId={productId}
                    events={data.events}
                    onePerson
                  />
                ) : (
                  <p className="text-muted">No events yet.</p>
                )}
              </div>
            </section>
          </div>
          <DeleteUser productId={productId} userId={userId} />
        </>
      ) : null}
    </section>
  )
}
