import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { buildSetupPrompt, nextAgentKeyName } from '../../worker/agent-prompt'
import { limits } from '../../worker/limits'
import { api, unwrap } from '../api'
import {
  Button,
  ButtonLink,
  Callout,
  CodeBlock,
  type Column,
  CopyButton,
  cardLook,
  copyToClipboard,
  EmptyState,
  ErrorLine,
  ErrorState,
  errorFor,
  Field,
  formatDate,
  formValue,
  labelLook,
  SkeletonRows,
  StatusBadge,
  Table,
  useConfirm,
  useToast,
} from '../ui'
import { productKey, useProductId } from './Product'

type Scope = 'full' | 'ingest'

type Key = {
  id: string
  name: string
  last4: string
  scope: Scope
  created_at: string
  revoked_at: string | null
}

const keyWarning = 'Anything holding this key can start your live rules.'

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
    <div
      className={`${cardLook} grid grid-cols-1 gap-6 p-4 sm:p-6 xl:grid-cols-2`}
    >
      <div className="min-w-0 space-y-4">
        <div>
          <h3 className="font-semibold">
            {autoCopied
              ? 'Prompt copied with your new write key'
              : 'Your new write key'}
          </h3>
          <p className="mt-1 text-muted">
            Copy it now. It will not be shown again: after this, the list keeps
            only the last 4 characters.
          </p>
        </div>
        <code className="block rounded-md border border-line bg-page px-3 py-2 font-mono text-sm break-all">
          {secret}
        </code>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={prompt} label="Copy prompt" />
          <CopyButton text={secret} label="Copy key" variant="quiet" />
          <ButtonLink to={`/products/${productId}/events`}>
            Open Events
          </ButtonLink>
          <Button variant="quiet" onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
      <div className="min-w-0 space-y-2">
        <h3 className="font-semibold">Paste into your coding agent</h3>
        <CodeBlock label="Prompt for your agent" tall>
          {prompt}
        </CodeBlock>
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
          json: { name, scope: 'full' },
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
      className="max-w-xl space-y-4 rounded-lg border border-line bg-card p-4 sm:p-6"
      onSubmit={(event) => {
        event.preventDefault()
        create.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <div>
        <h3 className="font-semibold">New write key</h3>
        <p className="mt-1 text-muted">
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

const scopeLabels: { id: Scope; label: string; help: string }[] = [
  {
    id: 'ingest',
    label: 'Limited',
    help: 'May only call ping, track, identify and unsubscribe. This is enough to send events.',
  },
  {
    id: 'full',
    label: 'Full access',
    help: 'May also delete a person and subscribe them again.',
  },
]

/**
 * `/settings/keys/new`, where an agent sends a person who needs a write key
 * (`request_write_key`). The link only fills in the name; the person decides,
 * and is the only one who sees the key.
 */
export function NewKeyPage() {
  const productId = useProductId()
  const [params] = useSearchParams()
  const queryClient = useQueryClient()
  const [scope, setScope] = useState<Scope>('ingest')
  const create = useMutation({
    mutationFn: (name: string) =>
      unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: { name, scope },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: keysKey(productId) }),
  })
  const list = `/products/${productId}/settings/keys`
  if (create.data) {
    const { secret, key } = create.data
    return (
      <section className={`${cardLook} max-w-xl space-y-4 p-4 sm:p-6`}>
        <div>
          <h2 className="text-base font-semibold">{key.name}</h2>
          <p className="mt-1 text-muted">
            Copy the key now. It will not be shown again. Put it in your
            server’s environment as{' '}
            <code className="font-mono">CATALYST_WRITE_KEY</code>, not in your
            agent’s chat.
          </p>
        </div>
        <code className="block rounded-md border border-line bg-page px-3 py-2 font-mono text-sm break-all">
          {secret}
        </code>
        <p>{keyWarning}</p>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={secret} label="Copy key" />
          <ButtonLink to={list}>Done</ButtonLink>
        </div>
      </section>
    )
  }
  return (
    <form
      noValidate
      className={`${cardLook} max-w-xl space-y-4 p-4 sm:p-6`}
      onSubmit={(event) => {
        event.preventDefault()
        create.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <div>
        <h2 className="text-base font-semibold">New write key</h2>
        <p className="mt-1 text-muted">
          Your server sends it with each event. Only you see it, once.
        </p>
      </div>
      <Callout tone="warn">{keyWarning}</Callout>
      <Field
        label="Key name"
        name="name"
        defaultValue={params.get('name') ?? ''}
        error={errorFor(create.error, 'name')}
      />
      <fieldset className="space-y-2">
        <legend className={labelLook}>What the key may do</legend>
        {scopeLabels.map((option) => (
          <label key={option.id} className="flex items-start gap-2">
            <input
              type="radio"
              name="scope"
              className="mt-1"
              checked={scope === option.id}
              onChange={() => setScope(option.id)}
            />
            <span>
              {option.label}
              <span className="block text-muted">{option.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create key'}
        </Button>
        <ButtonLink to={list}>Cancel</ButtonLink>
      </div>
      <ErrorLine message={errorFor(create.error, null)} />
    </form>
  )
}

export function KeysPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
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
          json: {
            name: nextAgentKeyName(list.data?.keys ?? []),
            scope: 'full',
          },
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
    onSuccess: () => toast('Key revoked'),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: keysKey(productId) }),
  })

  const keys: Key[] = list.data?.keys ?? []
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
  const quickButton = (
    <Button
      disabled={atKeyLimit || quickCreate.isPending}
      onClick={() => quickCreate.mutate()}
    >
      {quickCreate.isPending ? 'Creating…' : 'Create key & copy prompt'}
    </Button>
  )
  const askRevoke = async (key: Key) => {
    const yes = await confirm({
      title: `Revoke "${key.name}"?`,
      body: 'Servers that use it stop working within a minute.',
      confirm: 'Revoke',
    })
    if (yes) revoke.mutate(key.id)
  }
  const columns: Column<Key>[] = [
    {
      label: 'Name',
      cell: (key) => (
        <>
          <p className="font-medium">{key.name}</p>
          <p className="font-mono text-xs text-muted">ck_…{key.last4}</p>
          {key.scope === 'ingest' ? (
            <p className="text-xs text-muted">Limited access</p>
          ) : null}
        </>
      ),
    },
    {
      label: 'Created',
      width: 'md:w-40',
      wideOnly: true,
      cell: (key) => formatDate(key.created_at),
    },
    {
      label: 'Status',
      width: 'w-28 md:w-48',
      cell: (key) =>
        key.revoked_at ? (
          <>
            <StatusBadge tone="idle">Revoked</StatusBadge>
            <p className="mt-1 text-xs text-muted">
              {formatDate(key.revoked_at)}
            </p>
          </>
        ) : (
          <StatusBadge tone="good">Active</StatusBadge>
        ),
    },
    {
      label: 'Action',
      width: 'w-28',
      cell: (key) =>
        key.revoked_at ? null : (
          <Button
            variant="quiet"
            disabled={revoke.isPending}
            onClick={() => askRevoke(key)}
          >
            Revoke
          </Button>
        ),
    },
  ]

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Write keys</h2>
          <p className="mt-1 text-muted">
            Your server sends one with each{' '}
            <code className="font-mono">/v1/track</code> and{' '}
            <code className="font-mono">/v1/identify</code> call
            {list.data
              ? `. ${activeCount} of ${limits.activeWriteKeysPerProduct} active`
              : ''}
            .
          </p>
        </div>
        {keys.length > 0 && !creating && !secret ? (
          <div className="flex flex-wrap gap-2">
            {quickButton}
            {createButton}
          </div>
        ) : null}
      </div>
      <ErrorLine message={errorFor(quickCreate.error, null)} />
      <ErrorLine message={errorFor(revoke.error, null)} />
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
            <div className="flex flex-wrap justify-center gap-2">
              {quickButton}
              {createButton}
            </div>
          }
        >
          Generate a key with a ready-to-paste agent prompt, or name a key for a
          specific server. Each secret is shown only once.
        </EmptyState>
      ) : null}
      {list.isPending ? <SkeletonRows /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {keys.length > 0 ? (
        <Table
          label="Write keys"
          columns={columns}
          rows={keys}
          rowKey={(key) => key.id}
        />
      ) : null}
    </section>
  )
}
