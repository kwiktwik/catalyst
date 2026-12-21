import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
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
import { useProductId } from './Product'

function keysKey(id: string) {
  return ['keys', id] as const
}

/** The new key, shown once. It lives only in this screen's state. */
function NewKey({
  productId,
  secret,
  onDone,
}: {
  productId: string
  secret: string
  onDone: () => void
}) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="rounded-lg border border-[#1c1915] bg-white p-6">
      <h2 className="font-medium">Your new write key</h2>
      <p className="mt-1 text-sm text-[#3f3830]">
        Copy it now. It will not be shown again. After this, the list keeps only
        the last 4 characters.
      </p>
      <div className="mt-4 flex items-center gap-3">
        <code className="min-w-0 flex-1 overflow-x-auto rounded-md bg-[#f3efe6] px-3 py-2 font-mono text-sm">
          {secret}
        </code>
        <Button
          onClick={async () => {
            await navigator.clipboard.writeText(secret)
            setCopied(true)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="mt-4 text-sm text-[#3f3830]">
        Put this value in <code className="font-mono">CATALYST_WRITE_KEY</code>{' '}
        on your server. Never commit it, and never put it in a browser or an
        app. Then open Events and paste the guide into your coding agent. Where
        the guide says <code className="font-mono">YOUR_WRITE_KEY</code>, send
        this value.
      </p>
      <div className="mt-4 flex gap-3">
        <Link
          to={`/products/${productId}/events`}
          className="rounded-md bg-[#1c1915] px-4 py-2 text-sm font-medium text-[#f3efe6] hover:bg-[#3f3830]"
        >
          Open Events
        </Link>
        <Button variant="quiet" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  )
}

function CreateKeyForm({
  productId,
  onCreated,
  onCancel,
}: {
  productId: string
  onCreated: (secret: string) => void
  onCancel: () => void
}) {
  const queryClient = useQueryClient()
  const create = useMutation({
    mutationFn: (name: string) =>
      unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: { name },
        }),
      ),
    onSuccess: async ({ secret }) => {
      onCreated(secret)
      await queryClient.invalidateQueries({ queryKey: keysKey(productId) })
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
      <div>
        <h2 className="font-medium">New write key</h2>
        <p className="mt-1 text-sm text-[#3f3830]">
          Your server sends this with each event, as{' '}
          <code className="font-mono">Authorization: Bearer ck_…</code>. Name it
          after the server that will use it, so you can tell keys apart. The
          secret is shown once, on the next screen.
        </p>
      </div>
      <Field
        label="Key name"
        name="name"
        error={errorFor(create.error, 'name')}
      />
      <div className="flex gap-3">
        <Button type="submit" disabled={create.isPending}>
          Create key
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <ErrorLine message={errorFor(create.error, null)} />
    </form>
  )
}

export function KeysPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [creating, setCreating] = useState(false)
  const [secret, setSecret] = useState<string | null>(null)
  const list = useQuery({
    queryKey: keysKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].keys.$get({ param: { id: productId } })),
  })
  const revoke = useMutation({
    mutationFn: (keyId: string) =>
      unwrap(
        api.products[':id'].keys[':keyId'].$delete({
          param: { id: productId, keyId },
        }),
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: keysKey(productId) }),
  })

  const keys = list.data?.keys ?? []
  const createButton = (
    <Button
      onClick={() => {
        setSecret(null)
        setCreating(true)
      }}
    >
      Create key
    </Button>
  )

  return (
    <section>
      <div className="flex items-center justify-between">
        <h2 className="font-serif text-2xl">Keys</h2>
        {keys.length > 0 && !creating && !secret ? createButton : null}
      </div>
      <div className="mt-6 space-y-6">
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        {secret ? (
          <NewKey
            productId={productId}
            secret={secret}
            onDone={() => setSecret(null)}
          />
        ) : creating ? (
          <CreateKeyForm
            productId={productId}
            onCreated={(value) => {
              setCreating(false)
              setSecret(value)
            }}
            onCancel={() => setCreating(false)}
          />
        ) : list.data && keys.length === 0 ? (
          <EmptyState title="No write keys yet" action={createButton}>
            A write key is how your server sends events to this product. Create
            one and copy the secret on the next screen. It is shown only once.
          </EmptyState>
        ) : null}
        {keys.length > 0 ? (
          <ul className="divide-y divide-[#ddd4c5] rounded-lg border border-[#ddd4c5] bg-white/60">
            {keys.map((key) => (
              <li
                key={key.id}
                className="flex items-center justify-between gap-4 px-5 py-4"
              >
                <div className="min-w-0">
                  <p className="font-medium">{key.name}</p>
                  <p className="mt-0.5 text-sm text-[#6d6458]">
                    <span className="font-mono">ck_…{key.last4}</span> · Created{' '}
                    {formatDate(key.created_at)}
                  </p>
                </div>
                {key.revoked_at ? (
                  <span className="text-sm text-[#a8321f]">
                    Revoked {formatDate(key.revoked_at)}
                  </span>
                ) : (
                  <Button
                    variant="quiet"
                    disabled={revoke.isPending}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Revoke "${key.name}"? Servers that use it stop working within a minute.`,
                        )
                      ) {
                        revoke.mutate(key.id)
                      }
                    }}
                  >
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : null}
        <ErrorLine message={errorFor(revoke.error, null)} />
      </div>
    </section>
  )
}
