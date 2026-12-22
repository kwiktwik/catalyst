import { useQuery } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { api, unwrap } from '../api'
import { Button, ErrorLine } from '../ui'
import { EventsTable, JsonBlock } from './Events'
import { useProductId } from './Product'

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
          <div className="grid gap-6 xl:grid-cols-[22rem_minmax(0,1fr)] xl:items-start">
            <div className="rounded-xl border border-[#ddd4c5] bg-white/70 p-5 xl:sticky xl:top-20">
              <h3 className="font-medium">Traits</h3>
              <div className="mt-3">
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
        ) : null}
      </div>
    </section>
  )
}
