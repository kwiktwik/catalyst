import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import { Button, ErrorLine, errorFor, Field, formValue } from '../ui'
import { formatTime } from './Events'
import { productKey, useProductId } from './Product'
import { productsKey } from './Products'

const card = 'rounded-xl border border-[#ddd4c5] bg-white/70 p-6'

function RenameForm({ id, name }: { id: string; name: string }) {
  const queryClient = useQueryClient()
  const rename = useMutation({
    mutationFn: (newName: string) =>
      unwrap(
        api.products[':id'].$patch({ param: { id }, json: { name: newName } }),
      ),
    onSuccess: async ({ product }) => {
      queryClient.setQueryData(productKey(id), { product })
      await queryClient.invalidateQueries({ queryKey: productsKey })
    },
  })
  return (
    <form
      noValidate
      className={`${card} space-y-4`}
      onChange={() => rename.reset()}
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
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={rename.isPending}>
          Save
        </Button>
        {rename.isSuccess ? (
          <span role="status" className="text-sm text-[#6d6458]">
            Saved
          </span>
        ) : null}
      </div>
      <ErrorLine message={errorFor(rename.error, null)} />
    </form>
  )
}

const tableWords: Record<string, string> = {
  events: 'Events',
  deliveries: 'Messages',
  sessions: 'Expired logins',
  profiles: 'Users',
  event_names: 'Event names',
  suppressions: 'Unsubscribes',
  rules: 'Rules',
  channels: 'Channels',
  write_keys: 'Write keys',
  products: 'Products',
}

/** Always listed, also at 0. The others only go with a deleted product. */
const nightlyTables = ['events', 'deliveries', 'sessions']

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 px-4 py-2 text-sm">
      <dt>{label}</dt>
      <dd className="text-[#3f3830]">{value}</dd>
    </div>
  )
}

const list =
  'mt-3 divide-y divide-[#ddd4c5] rounded-md border border-[#ddd4c5] bg-white'

function DataKept({ id }: { id: string }) {
  const settings = useQuery({
    queryKey: ['settings', id],
    queryFn: () => unwrap(api.products[':id'].settings.$get({ param: { id } })),
  })
  const data = settings.data
  const removed: Record<string, number> = data?.last_prune?.removed ?? {}
  return (
    <div className={card}>
      <h3 className="font-medium">How long data is kept</h3>
      <ErrorLine message={settings.error?.message} />
      {data ? (
        <>
          <dl className={list}>
            <Row label="Events" value={`${data.retention.event_days} days`} />
            <Row
              label="Messages sent, skipped or failed"
              value={`${data.retention.delivery_days} days`}
            />
          </dl>
          <p className="mt-2 text-sm text-[#6d6458]">
            A message still waiting keeps its event. These are set where
            Catalyst is deployed, for every product.
          </p>
          <h3 className="mt-6 font-medium">Last cleanup</h3>
          {data.last_prune ? (
            <>
              <p className="mt-1 text-sm">
                Ran {formatTime(data.last_prune.ran_at)}. It removed, across
                every product on this Catalyst:
              </p>
              <dl className={list}>
                {Object.entries(tableWords)
                  .filter(
                    ([table]) =>
                      nightlyTables.includes(table) || removed[table],
                  )
                  .map(([table, label]) => (
                    <Row
                      key={table}
                      label={label}
                      value={(removed[table] ?? 0).toLocaleString()}
                    />
                  ))}
              </dl>
            </>
          ) : (
            <p className="mt-1 text-sm text-[#6d6458]">
              It has not run yet. It runs every night at 03:00 UTC.
            </p>
          )}
        </>
      ) : null}
    </div>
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
      className="space-y-4 rounded-xl border border-[#a8321f]/40 bg-white/70 p-6"
      onSubmit={(event) => {
        event.preventDefault()
        if (typed === name) remove.mutate()
      }}
    >
      <div>
        <h3 className="font-medium">Delete this product</h3>
        <p className="mt-1 text-sm text-[#3f3830]">
          Its keys stop working within a minute and messages still waiting are
          not sent. Its users, events, channels and rules are removed for good
          in the nightly cleanup. This cannot be undone.
        </p>
      </div>
      <div>
        <label
          htmlFor="delete-name"
          className="block text-sm font-medium text-[#3f3830]"
        >
          Type <span className="font-mono">{name}</span> to confirm
        </label>
        <input
          id="delete-name"
          value={typed}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
          className="mt-1 w-full rounded-md border border-[#cfc6b8] bg-white px-3 py-2 text-[#1c1915] outline-none focus:border-[#1c1915]"
        />
      </div>
      <Button type="submit" disabled={typed !== name || remove.isPending}>
        Delete product
      </Button>
      <ErrorLine message={remove.error?.message} />
    </form>
  )
}

/** Rename, how long data is kept and what the nightly prune last removed, and delete. */
export function SettingsPage() {
  const id = useProductId()
  const product = useQuery({
    queryKey: productKey(id),
    queryFn: () => unwrap(api.products[':id'].$get({ param: { id } })),
  })
  const name = product.data?.product.name
  return (
    <section className="max-w-3xl">
      <h2 className="font-serif text-2xl">Settings</h2>
      <div className="mt-6 space-y-6">
        {name === undefined ? null : (
          <RenameForm key={id} id={id} name={name} />
        )}
        <DataKept id={id} />
        {name === undefined ? null : <DeleteProduct id={id} name={name} />}
      </div>
    </section>
  )
}
