import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { NavLink, Outlet, useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import {
  Button,
  CopyButton,
  cardLook,
  Detail,
  Details,
  ErrorLine,
  ErrorState,
  errorFor,
  Field,
  formatTime,
  formValue,
  inputLook,
  labelLook,
  PageHeader,
  SkeletonRows,
  useToast,
} from '../ui'
import { productKey, useProductId } from './Product'
import { productsKey } from './Products'

const card = `${cardLook} p-4 sm:p-6`

function RenameForm({ id, name }: { id: string; name: string }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const rename = useMutation({
    mutationFn: (newName: string) =>
      unwrap(
        api.products[':id'].$patch({ param: { id }, json: { name: newName } }),
      ),
    onSuccess: async ({ product }) => {
      queryClient.setQueryData(
        productKey(id),
        (old: object | undefined) => old && { ...old, product },
      )
      toast('Saved')
      await queryClient.invalidateQueries({ queryKey: productsKey })
    },
  })
  return (
    <form
      noValidate
      className={`${card} space-y-4`}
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
      <Button type="submit" disabled={rename.isPending}>
        Save
      </Button>
      <ErrorLine message={errorFor(rename.error, null)} />
    </form>
  )
}

function DataKept({ id }: { id: string }) {
  const settings = useQuery({
    queryKey: ['settings', id],
    queryFn: () => unwrap(api.products[':id'].settings.$get({ param: { id } })),
  })
  const data = settings.data
  return (
    <section className={`${card} space-y-4`}>
      <h2 className="text-base font-semibold">How long data is kept</h2>
      {settings.isError ? (
        <ErrorState
          message={settings.error.message}
          onRetry={() => settings.refetch()}
        />
      ) : null}
      {data ? (
        <>
          <Details>
            <Detail label="Events">{data.retention.event_days} days</Detail>
            <Detail label="Messages sent, skipped or failed">
              {data.retention.delivery_days} days
            </Detail>
            <Detail label="Last cleanup">
              {data.last_prune
                ? formatTime(data.last_prune.ran_at)
                : 'It has not run yet. It runs every night at 03:00 UTC.'}
            </Detail>
          </Details>
          <p className="text-muted">
            A message still waiting keeps its event. These are set where
            Catalyst is deployed, for every product.
          </p>
        </>
      ) : null}
    </section>
  )
}

function DeleteProduct({ id, name }: { id: string; name: string }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [typed, setTyped] = useState('')
  const remove = useMutation({
    mutationFn: () => unwrap(api.products[':id'].$delete({ param: { id } })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: productsKey })
      navigate('/products')
    },
  })
  return (
    <form
      className={`${card} space-y-4`}
      onSubmit={(event) => {
        event.preventDefault()
        if (typed === name) remove.mutate()
      }}
    >
      <div>
        <h2 className="text-base font-semibold">Delete this product</h2>
        <p className="mt-1 text-muted">
          Its keys stop working within a minute and messages still waiting are
          not sent. Its users, events, channels and rules are removed for good
          in the nightly cleanup. This cannot be undone.
        </p>
      </div>
      <div>
        <label htmlFor="delete-name" className={labelLook}>
          Type <span className="font-mono break-all">{name}</span> to confirm
        </label>
        <input
          id="delete-name"
          value={typed}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
          className={inputLook}
        />
      </div>
      <Button
        type="submit"
        variant="quiet"
        disabled={typed !== name || remove.isPending}
      >
        Delete product
      </Button>
      <ErrorLine message={remove.error?.message} />
    </form>
  )
}

const tabs = [
  { to: '.', label: 'General' },
  { to: 'keys', label: 'Write keys' },
]

/** The title and tabs above every Settings screen. */
export function SettingsLayout() {
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" />
      <nav aria-label="Settings" className="border-b border-line">
        <ul className="flex gap-4">
          {tabs.map((tab) => (
            <li key={tab.to}>
              <NavLink
                to={tab.to}
                end={tab.to === '.'}
                className={({ isActive }) =>
                  `-mb-px block border-b-2 px-1 py-2 ${isActive ? 'border-accent font-medium text-accent' : 'border-transparent text-muted hover:text-ink'}`
                }
              >
                {tab.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <Outlet />
    </div>
  )
}

/** Rename, the product's id, how long data is kept, and delete. */
export function SettingsPage() {
  const id = useProductId()
  const product = useQuery({
    queryKey: productKey(id),
    queryFn: () => unwrap(api.products[':id'].$get({ param: { id } })),
  })
  const name = product.data?.product.name
  return (
    <div className="max-w-3xl space-y-6">
      {name === undefined ? (
        <SkeletonRows rows={2} />
      ) : (
        <RenameForm key={id} id={id} name={name} />
      )}
      <section
        className={`${card} flex flex-wrap items-center justify-between gap-3`}
      >
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Product id</h2>
          <p className="mt-1 font-mono text-xs break-all">{id}</p>
        </div>
        <CopyButton variant="quiet" label="Copy id" text={id} />
      </section>
      <DataKept id={id} />
      {name === undefined ? null : <DeleteProduct id={id} name={name} />}
    </div>
  )
}
