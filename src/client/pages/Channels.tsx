import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import type { Field } from '../../worker/channels/types'
import { buildChannelPrompt } from '../agent-prompt'
import { api, unwrap } from '../api'
import { FieldInputs, inputLook, readFields } from '../fields'
import {
  type Message,
  MessageEditor,
  messageProblem,
  NoTemplatesNudge,
  Nudge,
  readMessage,
  TemplateNudge,
  TemplatePreview,
  TemplateStatus,
  templatesQuery,
} from '../message-editor'
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorLine,
  errorFor,
  formValue,
  MissingKindNote,
  Field as TextField,
} from '../ui'
import { formatTime } from './Events'
import { useProductId } from './Product'

/**
 * The Channels screen. Every kind, form and label comes from
 * `/api/channel-kinds`; this file names no kind.
 */

type Kind = {
  kind: string
  label: string
  medium: string
  recipientTrait: string | null
  configFields: Field[]
  messageFields: Field[]
  /** The provider's templates can be listed. */
  templates?: boolean
  /** The provider can report deliveries and replies. */
  callback?: boolean
}

type Channel = {
  id: string
  kind: string
  kind_label: string
  name: string
  status: 'ok' | 'error'
  status_reason: string | null
  config: Record<string, unknown>
  secret_last4: Record<string, string>
}

type SendResult =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; retryable: boolean; reason: string; detail?: string }

type Mode =
  | { type: 'list' }
  | { type: 'pick' }
  | { type: 'connect'; kind: Kind }
  | { type: 'edit'; channel: Channel; kind: Kind }
  | { type: 'test'; channel: Channel; kind: Kind }
  | { type: 'templates'; channel: Channel }
  | { type: 'callback'; channel: Channel }

const kindsKey = ['channel-kinds'] as const

function channelsKey(productId: string) {
  return ['channels', productId] as const
}

const panel =
  'space-y-4 rounded-lg border border-[#ddd4c5] bg-white/60 p-6 text-left'

/** One short line per config field: the public value, or `…last4` for a secret. */
function ConfigSummary({
  channel,
  kind,
}: {
  channel: Channel
  kind: Kind | undefined
}) {
  const parts: string[] = []
  for (const field of kind?.configFields ?? []) {
    if (field.type === 'secret') {
      const last4 = channel.secret_last4[field.key]
      if (last4) parts.push(`${field.label} …${last4}`)
      continue
    }
    const value = channel.config[field.key]
    if (typeof value === 'string' && value) parts.push(value)
    else if (Array.isArray(value) && value.length > 0) {
      parts.push(`${field.label}: ${value.length}`)
    }
  }
  if (parts.length === 0) return null
  return (
    <p className="mt-0.5 truncate font-mono text-xs text-[#6d6458]">
      {parts.join(' · ')}
    </p>
  )
}

/** Connect (no `channel`) or edit (with one). Both are drawn from the kind's `configFields`. */
function ChannelForm({
  productId,
  kind,
  channel,
  onDone,
  onCancel,
}: {
  productId: string
  kind: Kind
  channel?: Channel
  onDone: () => void
  onCancel: () => void
}) {
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationFn: (body: { name: string; config: Record<string, unknown> }) =>
      channel
        ? unwrap(
            api.products[':id'].channels[':channelId'].$patch({
              param: { id: productId, channelId: channel.id },
              json: body,
            }),
          )
        : unwrap(
            api.products[':id'].channels.$post({
              param: { id: productId },
              json: { kind: kind.kind, ...body },
            }),
          ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: channelsKey(productId) })
      if (channel) {
        void queryClient.invalidateQueries({
          queryKey: templatesQuery(productId, channel.id).queryKey,
        })
      }
      onDone()
    },
  })
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
      <form
        noValidate
        className={panel}
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          save.mutate({
            name: formValue(form, 'name'),
            config: readFields(form, 'config', kind.configFields),
          })
        }}
      >
        <h3 className="font-medium">
          {channel ? `Edit ${channel.name}` : `Connect ${kind.label}`}
        </h3>
        <TextField
          label="Name"
          name="name"
          defaultValue={channel?.name ?? kind.label}
          error={errorFor(save.error, 'name')}
        />
        <FieldInputs
          group="config"
          fields={kind.configFields}
          values={channel?.config}
          last4={channel?.secret_last4}
          errorFor={(name) => errorFor(save.error, name)}
        />
        <div className="flex gap-3">
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? 'Checking…' : channel ? 'Save' : 'Connect'}
          </Button>
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
        </div>
        <ErrorLine message={errorFor(save.error, null)} />
      </form>
      <aside className="space-y-3 rounded-lg border border-[#ddd4c5] bg-white/50 p-5 text-sm text-[#3f3830]">
        <h4 className="font-medium text-[#1c1915]">About {kind.label}</h4>
        <p>
          {kind.recipientTrait ? (
            <>
              Messages are sent to each user's{' '}
              <code className="font-mono">{kind.recipientTrait}</code> trait.
              Send it via <code className="font-mono">/v1/identify</code> before
              triggering events.
            </>
          ) : (
            'Messages are delivered to the single endpoint you configure here.'
          )}
        </p>
        <p className="text-xs text-[#6d6458]">
          Secrets are encrypted at rest and never shown again after saving.
          Catalyst verifies your credentials before storing this channel.
        </p>
      </aside>
    </div>
  )
}

/** Send test: drawn from `messageFields`, plus "to" when the kind sends to a per-user address. */
function TestForm({
  productId,
  kind,
  channel,
  onClose,
}: {
  productId: string
  kind: Kind
  channel: Channel
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [result, setResult] = useState<SendResult | null>(null)
  const [message, setMessage] = useState<Message>({})
  const [problem, setProblem] = useState<{
    name: string
    message: string
  } | null>(null)
  const templates = useQuery({
    ...templatesQuery(productId, channel.id),
    enabled: kind.templates === true,
  })
  const send = useMutation({
    mutationFn: (body: { to?: string; message: Record<string, unknown> }) =>
      unwrap(
        api.products[':id'].channels[':channelId'].test.$post({
          param: { id: productId, channelId: channel.id },
          json: body,
        }),
      ),
    onSuccess: (data) => setResult(data.result),
    // Also after an error: a config that no longer opens turns the channel to `error`.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: channelsKey(productId) }),
  })
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
      <form
        noValidate
        className={panel}
        onChange={(event) => {
          const form = event.currentTarget
          setProblem(null)
          setMessage((current) =>
            readMessage(form, kind.messageFields, current),
          )
        }}
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          setResult(null)
          const whole = readMessage(form, kind.messageFields, message)
          const found = messageProblem(
            templates.data,
            kind.messageFields,
            whole,
            true,
          )
          setProblem(found)
          if (found) return
          send.mutate({
            ...(kind.recipientTrait ? { to: formValue(form, 'to') } : {}),
            message: whole,
          })
        }}
      >
        <h3 className="font-medium">Send a test with {channel.name}</h3>
        <p className="text-sm text-[#3f3830]">
          Sends one message with a sample event and user. It is not recorded as
          a delivery.
        </p>
        {kind.recipientTrait ? (
          <TextField
            label={`To (${kind.recipientTrait})`}
            name="to"
            error={errorFor(send.error, 'to')}
          />
        ) : null}
        <MessageEditor
          productId={productId}
          channelId={channel.id}
          fields={kind.messageFields}
          hasTemplates={kind.templates === true}
          message={message}
          errorFor={(name) =>
            problem?.name === name
              ? problem.message
              : errorFor(send.error, name)
          }
          onChange={setMessage}
        />
        <div className="flex gap-3">
          <Button type="submit" disabled={send.isPending}>
            {send.isPending ? 'Sending…' : 'Send test'}
          </Button>
          <Button variant="quiet" onClick={onClose}>
            Close
          </Button>
        </div>
        <ErrorLine message={errorFor(send.error, null)} />
        {result ? (
          result.ok ? (
            <p role="status" className="text-sm font-medium text-[#2f6b3a]">
              Sent.
            </p>
          ) : (
            <div role="alert" className="text-sm text-[#a8321f]">
              <p className="font-medium">Not sent: {result.reason}</p>
              {result.detail ? (
                <pre className="mt-1 overflow-x-auto font-mono text-xs whitespace-pre-wrap">
                  {result.detail}
                </pre>
              ) : null}
            </div>
          )
        ) : null}
      </form>
      <aside className="space-y-3 rounded-lg border border-[#ddd4c5] bg-white/50 p-5 text-sm text-[#3f3830]">
        <h4 className="font-medium text-[#1c1915]">Test delivery</h4>
        <p className="text-xs text-[#6d6458]">
          Use this to confirm credentials and template formatting before wiring
          up rules. Test sends skip Activity logs and retries.
        </p>
      </aside>
    </div>
  )
}

/** The provider's templates, read only: they are written and approved there. */
function TemplatesPanel({
  productId,
  channel,
  onClose,
}: {
  productId: string
  channel: Channel
  onClose: () => void
}) {
  const [search, setSearch] = useState('')
  const list = useQuery(templatesQuery(productId, channel.id))
  const wanted = search.trim().toLowerCase()
  const shown =
    list.data?.templates.filter((item) =>
      item.name.toLowerCase().includes(wanted),
    ) ?? []
  return (
    <div className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-medium">Templates of {channel.name}</h3>
        <div className="flex gap-2">
          <Button
            variant="quiet"
            disabled={list.isFetching}
            onClick={() => list.refetch()}
          >
            {list.isFetching ? 'Loading…' : 'Refresh'}
          </Button>
          <Button variant="quiet" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
      {list.isError ? <ErrorLine message={list.error.message} /> : null}
      {list.data?.problem ? (
        <TemplateNudge
          problem={list.data.problem}
          productId={productId}
          channelId={channel.id}
          sameTab
          loading={list.isFetching}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {list.data && !list.data.problem ? (
        <>
          <NoTemplatesNudge list={list.data} />
          <p className="text-sm text-[#3f3830]">
            To use one, choose it in a rule.{' '}
            {list.data.manage_url ? (
              <a
                href={list.data.manage_url}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2"
              >
                Create or edit templates at the provider
              </a>
            ) : null}
          </p>
          {list.data.templates.length === 0 ? null : (
            <input
              aria-label="Search templates"
              placeholder="Search by name"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className={inputLook}
            />
          )}
          {list.data.truncated ? (
            <p className="text-sm text-[#6d6458]">
              Only the first {list.data.templates.length} are shown.
            </p>
          ) : null}
          <ul className="divide-y divide-[#ddd4c5]">
            {shown.map((template) => (
              <li key={template.id} className="space-y-2 py-4">
                <div className="flex items-center justify-between gap-4">
                  <p className="min-w-0 break-words">
                    <span className="font-mono text-sm">{template.name}</span>{' '}
                    <span className="text-sm text-[#6d6458]">
                      {[template.language, template.category]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </p>
                  <TemplateStatus status={template.status} />
                </div>
                {template.problem ? (
                  <p className="text-sm text-[#a8321f]">{template.problem}</p>
                ) : null}
                <TemplatePreview template={template} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}

function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-sm font-medium text-[#3f3830]">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 rounded-md border border-[#ddd4c5] bg-white px-3 py-2 text-xs break-all">
          {value}
        </code>
        <CopyButton variant="quiet" label="Copy" text={value} />
      </div>
    </div>
  )
}

/** How to have the provider report deliveries and replies, and whether it does. */
function CallbackPanel({
  productId,
  channel,
  onEdit,
  onClose,
}: {
  productId: string
  channel: Channel
  onEdit: () => void
  onClose: () => void
}) {
  const info = useQuery({
    queryKey: ['channel-callback', productId, channel.id],
    queryFn: () =>
      unwrap(
        api.products[':id'].channels[':channelId'].callback.$get({
          param: { id: productId, channelId: channel.id },
        }),
      ),
  })
  const data = info.data
  return (
    <div className={panel}>
      <h3 className="font-medium">Delivery updates for {channel.name}</h3>
      <p className="text-sm text-[#3f3830]">
        Shows on Activity whether each message was delivered and read, and stops
        messages to a person who replies STOP.
      </p>
      {info.isError ? <ErrorLine message={info.error.message} /> : null}
      {data ? (
        <>
          {data.missing ? (
            <Nudge tone="info" title={data.missing}>
              <Button onClick={onEdit}>Edit the channel</Button>
            </Nudge>
          ) : null}
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            {data.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <CopyRow label="Callback URL" value={data.url} />
          <CopyRow label="Verify token" value={data.token} />
          <p className="text-sm text-[#6d6458]">
            {data.last_received_at
              ? `Last update received ${formatTime(data.last_received_at)}.`
              : 'No update received yet. One arrives after the next message is delivered.'}
          </p>
          {data.last_received_at ? null : (
            <p className="text-sm break-words text-[#6d6458]">
              {data.if_silent}
            </p>
          )}
        </>
      ) : null}
      <div className="flex gap-3">
        <Button
          variant="quiet"
          disabled={info.isFetching}
          onClick={() => info.refetch()}
        >
          {info.isFetching ? 'Checking…' : 'Check again'}
        </Button>
        <Button variant="quiet" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  )
}

function KindPicker({
  kinds,
  onPick,
  onCancel,
}: {
  kinds: Kind[]
  onPick: (kind: Kind) => void
  onCancel: () => void
}) {
  return (
    <div className={panel}>
      <h3 className="font-medium">Connect a channel</h3>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {kinds.map((kind) => (
          <li key={kind.kind}>
            <button
              type="button"
              onClick={() => onPick(kind)}
              className="h-full w-full rounded-md border border-[#cfc6b8] bg-white px-4 py-4 text-left transition-colors hover:border-[#1c1915]"
            >
              <span className="block font-medium">{kind.label}</span>
              <span className="mt-1 block text-xs text-[#6d6458]">
                {kind.recipientTrait
                  ? `Sends to each user's ${kind.recipientTrait}`
                  : 'Sends to one address of yours'}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <Button variant="quiet" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  )
}

export function ChannelsPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<Mode>({ type: 'list' })
  const kinds = useQuery({
    queryKey: kindsKey,
    queryFn: () => unwrap(api['channel-kinds'].$get()),
  })
  const list = useQuery({
    queryKey: channelsKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const remove = useMutation({
    mutationFn: (channelId: string) =>
      unwrap(
        api.products[':id'].channels[':channelId'].$delete({
          param: { id: productId, channelId },
        }),
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: channelsKey(productId) }),
  })

  const kindList: Kind[] = kinds.data?.kinds ?? []
  const kindOf = (name: string) => kindList.find((kind) => kind.kind === name)
  const channels: Channel[] = list.data?.channels ?? []
  const back = () => setMode({ type: 'list' })
  // `?edit=<channel>`: a nudge on another screen sent the person here to fix it.
  const [params, setParams] = useSearchParams()
  const editId = params.get('edit')
  const wanted = channels.find((channel) => channel.id === editId)
  const wantedKind = wanted && kindOf(wanted.kind)
  useEffect(() => {
    if (!wanted || !wantedKind) return
    setMode({ type: 'edit', channel: wanted, kind: wantedKind })
    setParams({}, { replace: true })
  }, [wanted, wantedKind, setParams])
  const connectButton = (
    <Button onClick={() => setMode({ type: 'pick' })}>Connect a channel</Button>
  )

  return (
    <section>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="font-serif text-2xl">Channels</h2>
          <p className="mt-1 text-sm text-[#6d6458]">
            Connect where Catalyst delivers messages using your own provider
            credentials.
          </p>
        </div>
        {channels.length > 0 && mode.type === 'list' ? connectButton : null}
      </div>
      <div className="mt-6 space-y-6">
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        {kinds.isError ? <ErrorLine message={kinds.error.message} /> : null}
        {mode.type === 'pick' ? (
          <KindPicker
            kinds={kindList}
            onPick={(kind) => setMode({ type: 'connect', kind })}
            onCancel={back}
          />
        ) : mode.type === 'connect' ? (
          <ChannelForm
            productId={productId}
            kind={mode.kind}
            onDone={back}
            onCancel={() => setMode({ type: 'pick' })}
          />
        ) : mode.type === 'edit' ? (
          <ChannelForm
            key={mode.channel.id}
            productId={productId}
            kind={mode.kind}
            channel={mode.channel}
            onDone={back}
            onCancel={back}
          />
        ) : mode.type === 'test' ? (
          <TestForm
            key={mode.channel.id}
            productId={productId}
            kind={mode.kind}
            channel={mode.channel}
            onClose={back}
          />
        ) : mode.type === 'templates' ? (
          <TemplatesPanel
            key={mode.channel.id}
            productId={productId}
            channel={mode.channel}
            onClose={back}
          />
        ) : mode.type === 'callback' ? (
          <CallbackPanel
            key={mode.channel.id}
            productId={productId}
            channel={mode.channel}
            onEdit={() => {
              const kind = kindOf(mode.channel.kind)
              if (kind) setMode({ type: 'edit', channel: mode.channel, kind })
            }}
            onClose={back}
          />
        ) : list.data && channels.length === 0 ? (
          <EmptyState title="No channels yet" action={connectButton}>
            A channel is how Catalyst sends a message: a kind and your own
            credentials for it. Rules send through the channels you connect
            here.
          </EmptyState>
        ) : null}
        {channels.length > 0 ? (
          <ul className="grid gap-4 xl:grid-cols-2">
            {channels.map((channel) => {
              const kind = kindOf(channel.kind)
              return (
                <li
                  key={channel.id}
                  className="flex flex-col justify-between rounded-xl border border-[#ddd4c5] bg-white/70 px-5 py-4"
                >
                  <div>
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <p className="font-medium">
                          {channel.name}{' '}
                          <span className="text-sm font-normal text-[#6d6458]">
                            · {channel.kind_label}
                          </span>
                        </p>
                        <ConfigSummary channel={channel} kind={kind} />
                      </div>
                      <span
                        className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${channel.status === 'ok' ? 'bg-[#dcebdc] text-[#2f6b3a]' : 'bg-[#f6dcd5] text-[#a8321f]'}`}
                      >
                        {channel.status === 'ok' ? 'OK' : 'Error'}
                      </span>
                    </div>
                    {channel.status === 'error' ? (
                      <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md bg-[#f6dcd5]/60 px-3 py-2">
                        <p
                          role="alert"
                          className="flex-1 text-sm text-[#a8321f]"
                        >
                          {channel.status_reason ??
                            'This channel stopped working.'}
                        </p>
                        {kind ? (
                          <Button
                            onClick={() =>
                              setMode({ type: 'edit', channel, kind })
                            }
                          >
                            Reconnect
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2 border-t border-[#e8e1d4] pt-3">
                    {kind ? (
                      <>
                        <CopyButton
                          variant="quiet"
                          label="Copy for agent"
                          text={buildChannelPrompt({
                            origin: window.location.origin,
                            productId,
                            channel,
                            kind,
                          })}
                        />
                        <Button
                          variant="quiet"
                          onClick={() =>
                            setMode({ type: 'edit', channel, kind })
                          }
                        >
                          Edit
                        </Button>
                        <Button
                          variant="quiet"
                          onClick={() =>
                            setMode({ type: 'test', channel, kind })
                          }
                        >
                          Send test
                        </Button>
                        {kind.templates ? (
                          <Button
                            variant="quiet"
                            onClick={() =>
                              setMode({ type: 'templates', channel })
                            }
                          >
                            Templates
                          </Button>
                        ) : null}
                        {kind.callback ? (
                          <Button
                            variant="quiet"
                            onClick={() =>
                              setMode({ type: 'callback', channel })
                            }
                          >
                            Delivery updates
                          </Button>
                        ) : null}
                      </>
                    ) : (
                      <MissingKindNote loading={kinds.isPending} />
                    )}
                    <Button
                      variant="quiet"
                      disabled={remove.isPending}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Remove "${channel.name}"? Rules that send through it will stop sending.`,
                          )
                        ) {
                          remove.mutate(channel.id)
                        }
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        ) : null}
        <ErrorLine message={errorFor(remove.error, null)} />
      </div>
    </section>
  )
}
