import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, NavLink, Outlet, useParams } from 'react-router'
import { api, unwrap } from '../api'
import {
  Button,
  copyToClipboard,
  ErrorLine,
  errorFor,
  Field,
  formValue,
} from '../ui'
import { productsKey } from './Products'

/** One entry per stage that adds a screen to a product. */
const menu = [
  { to: 'setup', label: 'Setup' },
  { to: 'events', label: 'Events' },
  { to: 'channels', label: 'Channels' },
  { to: 'rules', label: 'Rules' },
  { to: 'activity', label: 'Activity' },
  { to: 'keys', label: 'Keys' },
]

export function productKey(id: string) {
  return ['product', id] as const
}

export function useProductId(): string {
  return useParams().productId ?? ''
}

function RenameForm({
  id,
  name,
  onDone,
}: {
  id: string
  name: string
  onDone: () => void
}) {
  const queryClient = useQueryClient()
  const rename = useMutation({
    mutationFn: (newName: string) =>
      unwrap(
        api.products[':id'].$patch({ param: { id }, json: { name: newName } }),
      ),
    onSuccess: async ({ product }) => {
      queryClient.setQueryData(productKey(id), { product })
      await queryClient.invalidateQueries({ queryKey: productsKey })
      onDone()
    },
  })
  return (
    <form
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        rename.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <Field
        label="Product name"
        name="name"
        defaultValue={name}
        error={errorFor(rename.error, 'name')}
      />
      <ErrorLine message={errorFor(rename.error, null)} />
      <div className="flex gap-2">
        <Button type="submit" disabled={rename.isPending}>
          Save
        </Button>
        <Button variant="quiet" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function SidebarCounts({ productId }: { productId: string }) {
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
  const keys = useQuery({
    queryKey: ['keys', productId],
    queryFn: () =>
      unwrap(api.products[':id'].keys.$get({ param: { id: productId } })),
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
    keys: {
      count: keys.data?.keys.filter((key) => !key.revoked_at).length,
      of: 'active',
    },
  }

  return (
    <ul className="flex gap-1 overflow-x-auto lg:flex-col lg:overflow-visible">
      {menu.map((item) => {
        const badge = badgeFor[item.to]
        return (
          <li key={item.to} className="shrink-0">
            <NavLink
              to={item.to}
              className={({ isActive }) =>
                `flex items-center justify-between gap-3 rounded-md px-3 py-2 text-sm transition-colors ${isActive ? 'bg-[#1c1915] font-medium text-[#f3efe6]' : 'text-[#3f3830] hover:bg-[#e5ddd0]'}`
              }
            >
              {({ isActive }) => (
                <>
                  <span>{item.label}</span>
                  {badge?.count !== undefined ? (
                    <span
                      aria-hidden="true"
                      title={`${badge.count} ${badge.of}`}
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] leading-none ${isActive ? 'bg-white/15 text-[#f3efe6]' : 'bg-[#e3dacb] text-[#6d6458]'}`}
                    >
                      {badge.count}
                    </span>
                  ) : null}
                </>
              )}
            </NavLink>
          </li>
        )
      })}
    </ul>
  )
}

export function ProductLayout() {
  const id = useProductId()
  const [renaming, setRenaming] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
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
    <div className="flex min-h-[calc(100vh-3.5rem)] flex-col lg:flex-row">
      <aside className="border-b border-[#ddd4c5] bg-[#ece6da]/60 lg:sticky lg:top-14 lg:h-[calc(100vh-3.5rem)] lg:w-64 lg:overflow-y-auto lg:shrink-0 lg:border-r lg:border-b-0">
        <div className="flex flex-col gap-5 px-4 py-4 lg:min-h-full lg:px-5 lg:py-6">
          <div>
            <Link
              to="/products"
              className="text-xs font-medium text-[#6d6458] hover:text-[#1c1915]"
            >
              ← All products
            </Link>
            <div className="mt-3">
              {product.data ? (
                renaming ? (
                  <RenameForm
                    id={id}
                    name={product.data.product.name}
                    onDone={() => setRenaming(false)}
                  />
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <h1 className="min-w-0 break-words font-serif text-2xl font-normal leading-tight text-[#1c1915]">
                        {product.data.product.name}
                      </h1>
                      <button
                        type="button"
                        onClick={() => setRenaming(true)}
                        className="shrink-0 rounded border border-[#cfc6b8] px-2 py-0.5 text-xs text-[#3f3830] hover:bg-[#e5ddd0]"
                      >
                        Rename
                      </button>
                    </div>
                    <button
                      type="button"
                      title="Copy product ID"
                      onClick={async () => {
                        if (await copyToClipboard(id)) {
                          setCopiedId(true)
                          setTimeout(() => setCopiedId(false), 1500)
                        }
                      }}
                      className="block max-w-full truncate font-mono text-[11px] text-[#6d6458] hover:text-[#1c1915]"
                    >
                      {copiedId ? 'Copied ID' : id}
                    </button>
                  </div>
                )
              ) : (
                <div className="h-7 w-32 animate-pulse rounded bg-[#e3dacb]" />
              )}
            </div>
          </div>

          <nav aria-label="Product navigation" className="lg:flex-1">
            <SidebarCounts productId={id} />
          </nav>
        </div>
      </aside>

      <main className="min-w-0 flex-1 px-6 py-6 lg:px-10 lg:py-8">
        <Outlet />
      </main>
    </div>
  )
}
