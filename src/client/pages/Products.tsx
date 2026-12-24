import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import {
  Button,
  EmptyState,
  ErrorLine,
  ErrorState,
  errorFor,
  Field,
  formatDate,
  formValue,
  PageHeader,
  SkeletonRows,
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
      navigate(`/products/${product.id}/home`)
    },
  })
  return (
    <form
      noValidate
      className="max-w-xl space-y-4 rounded-lg border border-line bg-card p-6"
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
  const products = list.data?.products ?? []

  return (
    <main className="mx-auto max-w-content space-y-6 px-4 py-6 sm:px-6">
      <PageHeader
        title="Products"
        actions={
          products.length > 0 && !creating ? (
            <Button onClick={() => setCreating(true)}>Create product</Button>
          ) : null
        }
      >
        Each product has its own events, channels, rules, messages and write
        keys.
      </PageHeader>
      {creating ? (
        <CreateProductForm onCancel={() => setCreating(false)} />
      ) : null}
      {list.isPending ? <SkeletonRows /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {list.data && products.length === 0 && !creating ? (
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
      {products.length > 0 ? (
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {products.map((product) => (
            <li key={product.id}>
              <Link
                to={`/products/${product.id}/home`}
                className="block h-full rounded-lg border border-line bg-card p-4 hover:border-accent"
              >
                <p className="text-base font-semibold">{product.name}</p>
                <p className="mt-1 text-xs text-muted">
                  Created {formatDate(product.created_at)}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </main>
  )
}
