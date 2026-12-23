import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { limits } from '../../worker/limits'
import { buildSetupPrompt } from '../agent-prompt'
import { api, unwrap } from '../api'
import {
  Button,
  CopyButton,
  copyToClipboard,
  EmptyState,
  ErrorLine,
  errorFor,
  Field,
  formatDate,
  formValue,
  nextAgentKeyName,
} from '../ui'
import { productKey, useProductId } from './Product'

function keysKey(id: string) {
  return ['keys', id] as const
}

/** The new key and its ready-to-paste agent prompt, shown once. Lives only in this screen's state. */
function NewKey({
  productId,
  secret,
  autoCopied,
  onDone,
}: {
  productId: string
  secret: string
  autoCopied: boolean
  onDone: () => void
}) {
  const product = useQuery({
    queryKey: productKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].$get({ param: { id: productId } })),
  })
  const channels = useQuery({
    queryKey: ['channels', productId],
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const kinds = useQuery({
    queryKey: ['channel-kinds'],
    queryFn: () => unwrap(api['channel-kinds'].$get()),
  })
  const rules = useQuery({
    queryKey: ['rules', productId],
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })

  const prompt = buildSetupPrompt({
    origin: window.location.origin,
    productId,
    productName: product.data?.product.name,
    writeKey: secret,
    channels: channels.data?.channels ?? [],
    channelKinds: kinds.data?.kinds ?? [],
    rules: rules.data?.rules ?? [],
  })

  return (
    <div className="grid gap-6 rounded-xl border border-[#1c1915] bg-white p-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
      <div className="space-y-4">
        <div>
          <h2 className="font-medium">
            {autoCopied
              ? 'Prompt copied with your new write key'
              : 'Your new write key'}
          </h2>
          <p className="mt-1 text-sm text-[#3f3830]">
            Copy it now. It will not be shown again — after this, the list keeps
            only the last 4 characters.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <code className="min-w-0 flex-1 overflow-x-auto rounded-md bg-[#f3efe6] px-3 py-2 font-mono text-sm">
            {secret}
          </code>
          <CopyButton text={secret} label="Copy key" variant="quiet" />
        </div>
        <div className="flex flex-wrap gap-3 pt-2">
          <CopyButton text={prompt} label="Copy prompt" />
          <Link
            to={`/products/${productId}/events`}
            className="rounded-md border border-[#cfc6b8] px-4 py-2 text-sm font-medium hover:bg-[#e8e1d4]"
          >
            Open Events
          </Link>
          <Button variant="quiet" onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
      <div>
        <p className="text-sm font-medium">Paste into your coding agent</p>
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-[#1c1915] px-4 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
          {prompt}
        </pre>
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
  onCreated: (secret: string, autoCopied: boolean) => void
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
      onCreated(secret, false)
      await queryClient.invalidateQueries({ queryKey: keysKey(productId) })
    },
  })
  return (
    <form
      noValidate
      className="max-w-xl space-y-4 rounded-xl border border-[#ddd4c5] bg-white/70 p-6 text-left"
      onSubmit={(event) => {
        event.preventDefault()
        create.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <div>
        <h2 className="font-medium">New write key</h2>
        <p className="mt-1 text-sm text-[#3f3830]">
          Name it after the server that will use it. The secret is embedded in
          an agent prompt on the next screen and shown once.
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
  const [autoCopied, setAutoCopied] = useState(false)
  const list = useQuery({
    queryKey: keysKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].keys.$get({ param: { id: productId } })),
  })
  const product = useQuery({
    queryKey: productKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].$get({ param: { id: productId } })),
  })
  const channels = useQuery({
    queryKey: ['channels', productId],
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const kinds = useQuery({
    queryKey: ['channel-kinds'],
    queryFn: () => unwrap(api['channel-kinds'].$get()),
  })
  const rules = useQuery({
    queryKey: ['rules', productId],
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })
  const quickCreate = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: { name: nextAgentKeyName(list.data?.keys ?? []) },
        }),
      ),
    onSuccess: async ({ secret: newSecret }) => {
      const prompt = buildSetupPrompt({
        origin: window.location.origin,
        productId,
        productName: product.data?.product.name,
        writeKey: newSecret,
        channels: channels.data?.channels ?? [],
        channelKinds: kinds.data?.kinds ?? [],
        rules: rules.data?.rules ?? [],
      })
      const copied = await copyToClipboard(prompt)
      setCreating(false)
      setAutoCopied(copied)
      setSecret(newSecret)
      await queryClient.invalidateQueries({ queryKey: keysKey(productId) })
    },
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
  const activeCount = keys.filter((key) => !key.revoked_at).length
  const atKeyLimit = activeCount >= limits.activeWriteKeysPerProduct
  const createButton = (
    <Button
      variant="quiet"
      onClick={() => {
        setSecret(null)
        setAutoCopied(false)
        setCreating(true)
      }}
    >
      Create key
    </Button>
  )

  return (
    <section>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="font-serif text-2xl">Keys</h2>
          <p className="mt-1 text-sm text-[#6d6458]">
            Server-only write keys for{' '}
            <code className="font-mono">/v1/track</code> and{' '}
            <code className="font-mono">/v1/identify</code>
            {list.data
              ? ` · ${activeCount} of ${limits.activeWriteKeysPerProduct} active`
              : ''}
            .
          </p>
        </div>
        {keys.length > 0 && !creating && !secret ? (
          <div className="flex gap-2">
            <Button
              disabled={atKeyLimit || quickCreate.isPending}
              onClick={() => quickCreate.mutate()}
            >
              {quickCreate.isPending ? 'Creating…' : 'Create key & copy prompt'}
            </Button>
            {createButton}
          </div>
        ) : null}
      </div>
      <div className="mt-6 space-y-6">
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        <ErrorLine message={errorFor(quickCreate.error, null)} />
        {secret ? (
          <NewKey
            productId={productId}
            secret={secret}
            autoCopied={autoCopied}
            onDone={() => {
              setSecret(null)
              setAutoCopied(false)
            }}
          />
        ) : creating ? (
          <CreateKeyForm
            productId={productId}
            onCreated={(value, copied) => {
              setCreating(false)
              setAutoCopied(copied)
              setSecret(value)
            }}
            onCancel={() => setCreating(false)}
          />
        ) : list.data && keys.length === 0 ? (
          <EmptyState
            title="No write keys yet"
            action={
              <div className="flex flex-wrap justify-center gap-3">
                <Button
                  disabled={quickCreate.isPending}
                  onClick={() => quickCreate.mutate()}
                >
                  {quickCreate.isPending
                    ? 'Creating…'
                    : 'Create key & copy prompt'}
                </Button>
                {createButton}
              </div>
            }
          >
            Generate a key with a ready-to-paste agent prompt, or name a key for
            a specific server. Each secret is shown only once.
          </EmptyState>
        ) : null}
        {keys.length > 0 ? (
          <ul className="grid gap-4 xl:grid-cols-2">
            {keys.map((key) => (
              <li
                key={key.id}
                className="flex items-center justify-between gap-4 rounded-xl border border-[#ddd4c5] bg-white/70 px-5 py-4"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate font-medium">{key.name}</p>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${key.revoked_at ? 'bg-[#f6dcd5] text-[#a8321f]' : 'bg-[#dcebdc] text-[#2f6b3a]'}`}
                    >
                      {key.revoked_at ? 'Revoked' : 'Active'}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-[#6d6458]">
                    <span className="font-mono">ck_…{key.last4}</span> · Created{' '}
                    {formatDate(key.created_at)}
                  </p>
                </div>
                {key.revoked_at ? (
                  <span className="shrink-0 text-xs text-[#a8321f]">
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
