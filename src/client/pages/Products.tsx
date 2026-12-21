import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import {
  Button,
  EmptyState,
  ErrorLine,
  errorFor,
  Field,
  formatDate,
  formValue,
} from '../ui'

export const productsKey = ['products'] as const

function CreateProductForm({ onCancel }: { onCancel: () => void }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const create = useMutation({
    mutationFn: (name: string) =>
      unwrap(api.products.$post({ json: { name } })),
    onSuccess: async ({ product }) => {
      await queryClient.invalidateQueries({ queryKey: productsKey })
      navigate(`/products/${product.id}/setup`)
    },
  })
  return (
    <form
      noValidate
      className="space-y-4 rounded-lg border border-[#ddd4c5] bg-white/60 p-6 text-left"
      onSubmit={(event) => {
        event.preventDefault()
        create.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <Field
        label="Product name"
        name="name"
        error={errorFor(create.error, 'name')}
      />
      <div className="flex gap-3">
        <Button type="submit" disabled={create.isPending}>
          Create product
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <ErrorLine message={errorFor(create.error, null)} />
    </form>
  )
}

export function ProductsPage() {
  const [creating, setCreating] = useState(false)
  const list = useQuery({
    queryKey: productsKey,
    queryFn: () => unwrap(api.products.$get()),
  })

  return (
    <main className="mx-auto max-w-3xl px-8 py-10">
      <div className="flex items-center justify-between">
        <h1 className="font-serif text-4xl font-normal">Products</h1>
        {list.data && list.data.products.length > 0 && !creating ? (
          <Button onClick={() => setCreating(true)}>Create product</Button>
        ) : null}
      </div>
      <div className="mt-8">
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        {creating ? (
          <CreateProductForm onCancel={() => setCreating(false)} />
        ) : list.data && list.data.products.length === 0 ? (
          <EmptyState
            title="No products yet"
            action={
              <Button onClick={() => setCreating(true)}>Create product</Button>
            }
          >
            A product is one app or site of yours. Its write keys, events,
            channels and rules belong to it.
          </EmptyState>
        ) : null}
        {list.data && list.data.products.length > 0 ? (
          <ul className="mt-6 divide-y divide-[#ddd4c5] rounded-lg border border-[#ddd4c5] bg-white/60">
            {list.data.products.map((product) => (
              <li key={product.id}>
                <Link
                  to={`/products/${product.id}/setup`}
                  className="flex items-center justify-between px-5 py-4 hover:bg-[#e8e1d4]"
                >
                  <span className="font-medium">{product.name}</span>
                  <span className="text-sm text-[#6d6458]">
                    Created {formatDate(product.created_at)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </main>
  )
}
