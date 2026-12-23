import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { api, unwrap } from '../api'
import { Button, ErrorLine } from '../ui'
import { EventsTable, formatTime, JsonBlock } from './Events'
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
  const on = suppression !== undefined
  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="font-medium">{medium}</p>
          <p className="text-sm text-[#6d6458]">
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
            aria-label={`Unsubscribed from ${medium}`}
            disabled={change.isPending}
            onClick={() => change.mutate()}
            className={`relative h-6 w-11 shrink-0 rounded-full disabled:opacity-50 ${on ? 'bg-[#1c1915]' : 'bg-[#cfc6b8]'}`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white transition-transform ${on ? 'translate-x-5' : ''}`}
            />
          </button>
        ) : null}
      </div>
      <ErrorLine message={change.error?.message} />
    </li>
  )
}

/** Each medium the person can be reached on, with a switch, and any other they unsubscribed from. */
function Unsubscribed({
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
    <div>
      <h3 className="font-medium">Unsubscribed</h3>
      <p className="mt-1 text-sm text-[#6d6458]">
        Turn a switch on to stop every message to this person there.
      </p>
      <ul className="mt-2 divide-y divide-[#ddd4c5] rounded-md border border-[#ddd4c5] bg-white">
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
    </div>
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
  const remove = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].$delete({
          param: { id: productId, userId: encodeURIComponent(userId) },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ['user', productId, userId] }),
  })
  return (
    <div>
      <Button
        variant="quiet"
        disabled={remove.isPending}
        onClick={() => {
          if (
            window.confirm(
              `Delete "${userId}"? Their traits, events and messages are removed for good, and messages still waiting are not sent. Unsubscribes are kept.`,
            )
          ) {
            remove.mutate()
          }
        }}
      >
        Delete this user
      </Button>
      <ErrorLine message={remove.error?.message} />
    </div>
  )
}

/** One user of the product: traits, unsubscribes, then that user's latest 50 events. */
export function UserPage() {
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
  const unsubscribed = data ? (
    <Unsubscribed
      productId={productId}
      userId={userId}
      mediums={data.mediums}
      suppressions={data.unsubscribed}
    />
  ) : null

  return (
    <section>
      <Link
        to={`/products/${productId}/events`}
        className="text-sm text-[#6d6458] hover:text-[#1c1915]"
      >
        ← Events
      </Link>
      <div className="mt-2 flex items-center justify-between gap-4">
        <h2 className="min-w-0 truncate font-mono text-2xl">{userId}</h2>
        <Button
          variant="quiet"
          disabled={user.isFetching}
          onClick={() => user.refetch()}
        >
          {user.isFetching ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      <div className="mt-6 space-y-8">
        {user.isError ? <ErrorLine message={user.error.message} /> : null}
        {unknown ? (
          <div className="rounded-lg border border-dashed border-[#cfc6b8] px-6 py-10 text-center">
            <h3 className="font-serif text-xl">No such user yet</h3>
            <p className="mx-auto mt-2 max-w-md text-[#3f3830]">
              Catalyst has no traits and no events for this user id. It appears
              here after the first <code className="font-mono">track</code> or{' '}
              <code className="font-mono">identify</code> call that names it.
            </p>
          </div>
        ) : null}
        {data && !unknown ? (
          <div className="grid gap-6 xl:grid-cols-[22rem_minmax(0,1fr)] xl:items-start">
            <div className="space-y-6 xl:sticky xl:top-20 xl:max-h-[calc(100vh-6rem)] xl:overflow-y-auto">
              <div className="rounded-xl border border-[#ddd4c5] bg-white/70 p-5">
                <h3 className="font-medium">Traits</h3>
                <div className="mt-3">
                  {data.profile &&
                  Object.keys(data.profile.traits).length > 0 ? (
                    <JsonBlock value={data.profile.traits} />
                  ) : (
                    <p className="text-sm text-[#6d6458]">
                      No traits yet. Send them with{' '}
                      <code className="font-mono">identify</code> or in{' '}
                      <code className="font-mono">traits</code> on a{' '}
                      <code className="font-mono">track</code> call.
                    </p>
                  )}
                </div>
              </div>
              {unsubscribed}
            </div>
            <div className="min-w-0">
              <h3 className="font-medium">Latest events</h3>
              <div className="mt-3">
                {data.events.length > 0 ? (
                  <EventsTable productId={productId} events={data.events} />
                ) : (
                  <p className="text-sm text-[#6d6458]">No events yet.</p>
                )}
              </div>
            </div>
          </div>
        ) : data && data.unsubscribed.length > 0 ? (
          unsubscribed
        ) : null}
        {data && !unknown ? (
          <DeleteUser productId={productId} userId={userId} />
        ) : null}
      </div>
    </section>
  )
}
