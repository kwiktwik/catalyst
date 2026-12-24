import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import {
  Button,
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

/** One field: the product's name. Then the new product's Home. */
function CreateProductForm({ onCancel }: { onCancel?: () => void }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const create = useMutation({
    mutationFn: (name: string) =>
      unwrap(api.products.$post({ json: { name } })),
    onSuccess: ({ product }) => {
      // First away from here: with the new product in the list, this form is gone.
      navigate(`/products/${product.id}/home`)
      return queryClient.invalidateQueries({ queryKey: productsKey })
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
        {onCancel ? (
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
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

  // The first login asks this one thing.
  if (list.data && products.length === 0) {
    return (
      <main className="mx-auto max-w-content space-y-6 px-4 py-6 sm:px-6">
        <PageHeader title="What is your product called?">
          A product is one app or site of yours. You can change the name later,
          and add more products.
        </PageHeader>
        <CreateProductForm />
      </main>
    )
  }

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
