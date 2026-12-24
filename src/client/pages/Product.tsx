import { useQuery } from '@tanstack/react-query'
import { NavLink, Outlet, ScrollRestoration, useParams } from 'react-router'
import { api, unwrap } from '../api'
import { ErrorState, Menu, type MenuItem } from '../ui'
import { productsKey } from './Products'

/** One entry per screen of a product. `preview`: only while that part is on. */
const menu: { to: string; label: string; preview?: 'flows' }[] = [
  { to: 'home', label: 'Home' },
  { to: 'rules', label: 'Rules' },
  { to: 'flows', label: 'Flows', preview: 'flows' },
  { to: 'messages', label: 'Messages' },
  { to: 'people', label: 'People' },
  { to: 'events', label: 'Events' },
  { to: 'channels', label: 'Channels' },
  { to: 'agents', label: 'Agents' },
  { to: 'settings', label: 'Settings' },
]

export function productKey(id: string) {
  return ['product', id] as const
}

/** The product, and which unfinished parts are on in this installation. */
export function productQuery(id: string) {
  return {
    queryKey: productKey(id),
    queryFn: () => unwrap(api.products[':id'].$get({ param: { id } })),
  }
}

export function useProductId(): string {
  return useParams().productId ?? ''
}

function ProductMenu({ productId }: { productId: string }) {
  const product = useQuery(productQuery(productId))
  const shown = menu.filter(
    ({ preview }) => !preview || product.data?.preview.includes(preview),
  )
  const eventNames = useQuery({
    queryKey: ['event-names', productId],
    queryFn: () =>
      unwrap(
        api.products[':id']['event-names'].$get({ param: { id: productId } }),
      ),
  })
  const channels = useQuery({
    queryKey: ['channels', productId],
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const rules = useQuery({
    queryKey: ['rules', productId],
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })

  // What each badge counts; `of` completes its tooltip, as in "2 active".
  const badgeFor: Record<string, { count?: number; of: string }> = {
    events: {
      count: eventNames.data?.event_names.length,
      of: eventNames.data?.event_names.length === 1 ? 'name' : 'names',
    },
    channels: { count: channels.data?.channels.length, of: 'connected' },
    rules: {
      count: rules.data?.rules.filter((rule) => rule.enabled).length,
      of: 'active',
    },
  }

  return (
    <ul className="grid grid-cols-3 gap-1 sm:flex lg:flex-col">
      {shown.map((item) => {
        const badge = badgeFor[item.to]
        return (
          <li key={item.to}>
            <NavLink
              to={item.to}
              className={({ isActive }) =>
                `flex items-center justify-center gap-2 rounded-md px-3 py-2 lg:justify-between ${isActive ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-subtle'}`
              }
            >
              <span>{item.label}</span>
              {badge?.count !== undefined ? (
                <span
                  aria-hidden="true"
                  title={`${badge.count} ${badge.of}`}
                  className="hidden text-xs text-muted sm:inline"
                >
                  {badge.count}
                </span>
              ) : null}
            </NavLink>
          </li>
        )
      })}
    </ul>
  )
}

/** The product's name; opens the account's other products. */
function ProductSwitcher({ id, name }: { id: string; name: string }) {
  const list = useQuery({
    queryKey: productsKey,
    queryFn: () => unwrap(api.products.$get()),
  })
  const items: MenuItem[] = (list.data?.products ?? []).map((product) => ({
    key: product.id,
    label: product.name,
    to: `/products/${product.id}/home`,
    current: product.id === id,
  }))
  return (
    <Menu
      label={`${name}: switch product`}
      align="start"
      trigger={
        <>
          <span className="truncate">{name}</span>
          <svg
            aria-hidden="true"
            viewBox="0 0 12 12"
            className="h-3 w-3 shrink-0 fill-none stroke-current stroke-2 text-muted"
          >
            <path d="M2 4l4 4 4-4" />
          </svg>
        </>
      }
      triggerLook="flex w-full items-center justify-between gap-2 rounded-md border border-line bg-card px-3 py-2 text-left font-semibold hover:bg-subtle"
      items={[...items, { label: 'All products', to: '/products' }]}
    />
  )
}

export function ProductLayout() {
  const id = useProductId()
  const product = useQuery(productQuery(id))

  if (product.isError) {
    return (
      <main className="mx-auto max-w-content p-4 sm:p-6">
        <ErrorState
          message={product.error.message}
          onRetry={() => product.refetch()}
        />
      </main>
    )
  }

  return (
    <div className="lg:flex">
      {/* A new screen starts at its top; Back returns to where the person was. */}
      <ScrollRestoration />
      <aside className="space-y-3 border-b border-line bg-card p-4 lg:sticky lg:top-14 lg:h-[calc(100dvh-3.5rem)] lg:w-60 lg:shrink-0 lg:overflow-y-auto lg:border-r lg:border-b-0">
        {product.data ? (
          <ProductSwitcher id={id} name={product.data.product.name} />
        ) : (
          <div className="h-10 animate-pulse rounded-md bg-subtle" />
        )}
        <nav aria-label="Product">
          <ProductMenu productId={id} />
        </nav>
      </aside>

      <main className="min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-content">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
