import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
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
  formatTime,
  formValue,
  PageHeader,
  SkeletonRows,
  useToast,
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

const offersKey = ['moves'] as const

type Offer = InferResponseType<typeof api.moves.$get, 200>['moves'][number]

function OfferCard({
  offer,
  onProblem,
}: {
  offer: Offer
  /** Shown by the list: a refused offer is gone from it a moment later. */
  onProblem: (message: string | undefined) => void
}) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const param = { moveId: offer.id }
  // Also after a refusal: what is no longer offered goes from the screen.
  const onSettled = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: offersKey }),
      queryClient.invalidateQueries({ queryKey: productsKey }),
    ])
  const onMutate = () => onProblem(undefined)
  const onError = (error: Error) => onProblem(error.message)
  const accept = useMutation({
    mutationFn: () => unwrap(api.moves[':moveId'].accept.$post({ param })),
    onSuccess: () => toast(`${offer.product_name} is yours now`),
    onMutate,
    onError,
    onSettled,
  })
  const decline = useMutation({
    mutationFn: () => unwrap(api.moves[':moveId'].decline.$post({ param })),
    onSuccess: () => toast('Declined'),
    onMutate,
    onError,
    onSettled,
  })
  const busy = accept.isPending || decline.isPending
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-card p-4">
      <div className="min-w-0">
        <p className="[overflow-wrap:anywhere]">
          {offer.from} wants to give you{' '}
          <span className="font-semibold">{offer.product_name}</span>
        </p>
        <p className="mt-1 text-xs text-muted">
          With everything in it. Answer before {formatTime(offer.expires_at)}.
        </p>
      </div>
      <div className="flex gap-2">
        <Button variant="quiet" disabled={busy} onClick={() => accept.mutate()}>
          Accept
          <span className="sr-only">&nbsp;{offer.product_name}</span>
        </Button>
        <Button
          variant="quiet"
          disabled={busy}
          onClick={() => decline.mutate()}
        >
          Decline
          <span className="sr-only">&nbsp;{offer.product_name}</span>
        </Button>
      </div>
    </li>
  )
}

/** Products other accounts want to give to this one (docs/ACCOUNTS.md, "Move a product"). */
function Offers() {
  const [problem, setProblem] = useState<string>()
  const offers = useQuery({
    queryKey: offersKey,
    queryFn: () => unwrap(api.moves.$get()),
  })
  if (offers.isError) {
    return (
      <ErrorState
        message={offers.error.message}
        onRetry={() => offers.refetch()}
      />
    )
  }
  const moves = offers.data?.moves ?? []
  if (moves.length === 0 && !problem) return null
  return (
    <section aria-label="Offered to you">
      {moves.length > 0 ? (
        <ul className="space-y-3">
          {moves.map((offer) => (
            <OfferCard key={offer.id} offer={offer} onProblem={setProblem} />
          ))}
        </ul>
      ) : null}
      <ErrorLine message={problem} />
    </section>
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
        <Offers />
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
      <Offers />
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
