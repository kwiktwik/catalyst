import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { NavLink, Outlet, useParams } from 'react-router'
import { api, unwrap } from '../api'
import { Button, ErrorLine, errorFor, Field, formValue } from '../ui'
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
      className="flex flex-wrap items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        rename.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <div className="min-w-64 flex-1">
        <Field
          label="Product name"
          name="name"
          defaultValue={name}
          error={errorFor(rename.error, 'name')}
        />
        <ErrorLine message={errorFor(rename.error, null)} />
      </div>
      <div className="mt-6 flex gap-3">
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

export function ProductLayout() {
  const id = useProductId()
  const [renaming, setRenaming] = useState(false)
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
          renaming ? (
            <RenameForm
              id={id}
              name={product.data.product.name}
              onDone={() => setRenaming(false)}
            />
          ) : (
            <div className="flex items-center gap-4">
              <h1 className="font-serif text-4xl font-normal">
                {product.data.product.name}
              </h1>
              <Button variant="quiet" onClick={() => setRenaming(true)}>
                Rename
              </Button>
            </div>
          )
        ) : null}
        <p className="mt-1 font-mono text-xs text-[#6d6458]">{id}</p>
        <div className="mt-8">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
