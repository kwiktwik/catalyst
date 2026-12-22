import { useQuery } from '@tanstack/react-query'
import { NavLink, Outlet, useParams } from 'react-router'
import { api, unwrap } from '../api'
import { ErrorLine } from '../ui'

/** One entry per stage that adds a screen to a product. */
const menu = [
  { to: 'setup', label: 'Setup' },
  { to: 'events', label: 'Events' },
  { to: 'channels', label: 'Channels' },
  { to: 'rules', label: 'Rules' },
  { to: 'activity', label: 'Activity' },
  { to: 'keys', label: 'Keys' },
  { to: 'settings', label: 'Settings' },
]

export function productKey(id: string) {
  return ['product', id] as const
}

export function useProductId(): string {
  return useParams().productId ?? ''
}

export function ProductLayout() {
  const id = useProductId()
  const product = useQuery({
    queryKey: productKey(id),
    queryFn: () => unwrap(api.products[':id'].$get({ param: { id } })),
  })

  if (product.isError) {
    return (
      <main className="mx-auto max-w-3xl px-8 py-10">
        <ErrorLine message={product.error.message} />
      </main>
    )
  }

  return (
    <div className="mx-auto flex max-w-5xl gap-10 px-8 py-10">
      <nav className="w-40 shrink-0">
        <ul className="space-y-1">
          {menu.map((item) => (
            <li key={item.to}>
              <NavLink
                to={item.to}
                className={({ isActive }) =>
                  `block rounded-md px-3 py-2 text-sm ${isActive ? 'bg-[#1c1915] text-[#f3efe6]' : 'hover:bg-[#e8e1d4]'}`
                }
              >
                {item.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <main className="min-w-0 flex-1">
        {product.data ? (
          <h1 className="font-serif text-4xl font-normal">
            {product.data.product.name}
          </h1>
        ) : null}
        <p className="mt-1 font-mono text-xs text-[#6d6458]">{id}</p>
        <div className="mt-8">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
