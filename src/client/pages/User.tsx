import { useMutation, useQuery } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { api, unwrap } from '../api'
import { Button, ErrorLine } from '../ui'
import { EventsTable, formatTime, JsonBlock } from './Events'
import { useProductId } from './Product'

/** Mediums this person asked to stop, with a way back. Nothing when there are none. */
function OptOuts({ productId, userId }: { productId: string; userId: string }) {
  const list = useQuery({
    queryKey: ['opt-outs', productId, userId],
    queryFn: () =>
      unwrap(
        api.products[':id'].users[':userId']['opt-outs'].$get({
          param: { id: productId, userId },
        }),
      ),
  })
  const allow = useMutation({
    mutationFn: (medium: string) =>
      unwrap(
        api.products[':id'].users[':userId']['opt-outs'][':medium'].$delete({
          param: { id: productId, userId, medium },
        }),
      ),
    onSettled: () => list.refetch(),
  })
  const items = list.data?.opt_outs ?? []
  if (items.length === 0 && !list.isError) return null
  return (
    <div>
      <h3 className="font-medium">Asked for no more messages</h3>
      <ErrorLine message={list.error?.message ?? allow.error?.message} />
      <ul className="mt-2 space-y-2">
        {items.map((item) => (
          <li
            key={item.medium}
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#ddd4c5] bg-white/60 px-4 py-3 text-sm"
          >
            <span>
              {item.label}, from{' '}
              <span className="font-mono">{item.address}</span>, on{' '}
              {formatTime(item.opted_out_at)}
            </span>
            <Button
              variant="quiet"
              disabled={allow.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Allow ${item.label} messages to ${item.address} again? Do this only if this person agreed to it.`,
                  )
                ) {
                  allow.mutate(item.medium)
                }
              }}
            >
              Allow again
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** One user of the product: traits, then that user's latest 50 events. */
export function UserPage() {
  const productId = useProductId()
  const userId = useParams().userId ?? ''
  const user = useQuery({
    queryKey: ['user', productId, userId],
    queryFn: () =>
      unwrap(
        api.products[':id'].users[':userId'].$get({
          param: { id: productId, userId },
        }),
      ),
  })
  const data = user.data
  const unknown =
    data != null && data.profile == null && data.events.length === 0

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
          <>
            <OptOuts productId={productId} userId={userId} />
            <div>
              <h3 className="font-medium">Traits</h3>
              <div className="mt-2">
                {data.profile && Object.keys(data.profile.traits).length > 0 ? (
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
            <div>
              <h3 className="font-medium">Latest events</h3>
              <div className="mt-2">
                {data.events.length > 0 ? (
                  <EventsTable productId={productId} events={data.events} />
                ) : (
                  <p className="text-sm text-[#6d6458]">No events yet.</p>
                )}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </section>
  )
}
