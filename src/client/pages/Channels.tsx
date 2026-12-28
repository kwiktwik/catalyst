import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  Link,
  Navigate,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router'
import { buildChannelPrompt } from '../../worker/agent-prompt'
import type { Field, SetupItem } from '../../worker/channels/types'
import { limits } from '../../worker/limits'
import { channelTask, connectChannelTask } from '../agent-block'
import { AskAgent, useCopyBlock } from '../agent-key'
import { api, unwrap } from '../api'
import {
  conflictOf,
  EditConflict,
  useAskOnConflict,
  useReadAgain,
} from '../changes'
import { FieldInputs, readFields } from '../fields'
import {
  editChannelPath,
  type Message,
  MessageEditor,
  messageProblem,
  missingKindItem,
  NoTemplatesNudge,
  Nudge,
  readMessage,
  TemplateNudge,
  TemplatePreview,
  TemplateStatus,
  templatesQuery,
} from '../message-editor'
import { fromHome, homePath, useFromHome } from '../paths'
import {
  Button,
  ButtonLink,
  Callout,
  CopyButton,
  cardLook,
  Drawer,
  EmptyState,
  ErrorLine,
  ErrorState,
  errorFor,
  formatTime,
  formValue,
  inputLook,
  labelLook,
  linkLook,
  type MenuItem,
  NoMatches,
  PageHeader,
  RowMenu,
  SkeletonRows,
  StatusBadge,
  Field as TextField,
  useConfirm,
  useToast,
} from '../ui'
import { UnsavedGuard } from '../unsaved'
import { useChannelPaceOn, useProductId } from './Product'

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
  /** What a person needs before the form, and where to find it. */
  setup?: SetupItem[]
}

type Pace = { per_minute: number | null; per_day: number | null }

type Channel = {
  id: string
  kind: string
  kind_label: string
  name: string
  status: 'ok' | 'error'
  status_reason: string | null
  config: Record<string, unknown>
  secret_last4: Record<string, string>
  last_sent_at: string | null
  pace: Pace
  /** Sent back with an edit, so an edit made meanwhile is not lost. */
  revision: number
}

/** The two limits of a pace, as the form names them. */
const paceFields = [
  {
    key: 'per_minute',
    label: 'Most messages in a minute',
    says: 'a minute',
    ...limits.pace.perMinute,
  },
  {
    key: 'per_day',
    label: 'Most messages in 24 hours',
    says: 'in 24 hours',
    ...limits.pace.perDay,
  },
] as const

/** "At most 60 a minute and 1000 in 24 hours", or `null` without a pace. */
function paceSentence(pace: Pace): string | null {
  const parts = paceFields.flatMap(({ key, says }) =>
    pace[key] === null ? [] : [`${pace[key]} ${says}`],
  )
  return parts.length === 0 ? null : `At most ${parts.join(' and ')}`
}

type SendResult =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; retryable: boolean; reason: string; detail?: string }

function channelsKey(productId: string) {
  return ['channels', productId] as const
}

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
    <p className="mt-0.5 font-mono text-xs text-muted [overflow-wrap:anywhere]">
      {parts.join(' · ')}
    </p>
  )
}

/** What the link of an agent fills in: `?name=…&config.<key>=…&pace.per_minute=…`. A secret is never taken from a link. */
type Suggested = {
  name?: string
  config: Record<string, string>
  /** As typed: empty takes the limit away. */
  pace: Partial<Record<keyof Pace, string>>
}

function useSuggested(kind: Kind): Suggested {
  const [params] = useSearchParams()
  const config: Record<string, string> = {}
  for (const field of kind.configFields) {
    const value = params.get(`config.${field.key}`)
    if (value !== null && field.type !== 'secret') config[field.key] = value
  }
  const pace: Suggested['pace'] = {}
  for (const { key } of paceFields) {
    const value = params.get(`pace.${key}`)
    if (value !== null) pace[key] = value
  }
  return { name: params.get('name') ?? undefined, config, pace }
}

/** Which fields a link filled in, and what they are now, so the person does not save them unseen. */
function SuggestedNote({
  kind,
  channel,
  suggested,
  withPace,
}: {
  kind: Kind
  channel?: Channel
  suggested: Suggested
  /** The form has the fields of the pace. */
  withPace: boolean
}) {
  const filled = [
    ...(suggested.name === undefined
      ? []
      : [{ key: 'name', label: 'Name', now: channel?.name }]),
    ...kind.configFields
      .filter((field) => field.key in suggested.config)
      .map((field) => {
        const now = channel?.config[field.key]
        return {
          key: field.key,
          label: field.label,
          now: Array.isArray(now) ? now.join(', ') : now,
        }
      }),
    ...paceFields
      .filter(({ key }) => withPace && suggested.pace[key] !== undefined)
      .map(({ key, label }) => ({
        key: `pace.${key}`,
        label,
        now: channel?.pace[key]?.toString(),
      })),
  ]
  if (filled.length === 0) return null
  return (
    <Callout tone="warn" role="status">
      <p className="font-medium">
        The link you opened filled in some fields. Check them before you{' '}
        {channel ? 'save' : 'connect'}.
      </p>
      <ul className="mt-1 list-disc pl-5 [overflow-wrap:anywhere]">
        {filled.map((field) => (
          <li key={field.key}>
            {field.label}
            {channel
              ? `, now ${typeof field.now === 'string' && field.now ? field.now : 'empty'}`
              : ''}
          </li>
        ))}
      </ul>
    </Callout>
  )
}

/** To compare a form with how it was filled in: an old value typed back is no change. */
function everythingIn(form: HTMLFormElement): string {
  return JSON.stringify([...new FormData(form)])
}

/** An empty field is no limit. What is no number goes out as 0, which the server refuses in words. */
function readPace(form: HTMLFormElement): Pace {
  const read = (key: keyof Pace) => {
    const typed = formValue(form, `pace.${key}`).trim()
    return typed === '' ? null : Number(typed) || 0
  }
  return { per_minute: read('per_minute'), per_day: read('per_day') }
}

/** How fast the channel sends (docs/CHANNELS.md, "Pace"). */
function PaceFields({
  pace,
  suggested,
  error,
}: {
  pace: Pace
  suggested: Suggested['pace']
  error: string | undefined
}) {
  return (
    <fieldset className="space-y-3 border-t border-line pt-4">
      <legend className="sr-only">Pace</legend>
      <div>
        <h2 className="font-medium">Pace</h2>
        <p className="mt-1 text-muted">
          Messages over the pace wait and go out later, transactional ones
          first. One that waited {limits.pace.waitMs / 3_600_000} hours is not
          sent. Leave a field empty for no limit.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {paceFields.map(({ key, label, min, max }) => (
          <TextField
            key={key}
            label={`${label} (${min} to ${max})`}
            name={`pace.${key}`}
            defaultValue={suggested[key] ?? pace[key]?.toString() ?? ''}
            error={undefined}
          />
        ))}
      </div>
      <ErrorLine message={error} />
    </fieldset>
  )
}

/** Connect (no `channel`) or edit (with one). Both are drawn from the kind's `configFields`. */
function ChannelForm({
  productId,
  kind,
  channel,
  onDone,
  onCancel,
  onReload,
}: {
  productId: string
  kind: Kind
  channel?: Channel
  onDone: () => void
  onCancel: () => void
  /** Starts the form again from the channel as it is now. */
  onReload?: () => void
}) {
  const queryClient = useQueryClient()
  const readAgain = useReadAgain()
  const element = useRef<HTMLFormElement>(null)
  const suggested = useSuggested(kind)
  const paceOn = useChannelPaceOn()
  // One that is stored can be taken away, also where none can be set.
  const withPace =
    channel !== undefined && (paceOn || paceSentence(channel.pace) !== null)
  // The revision the form was filled in from. `channel` may be a newer one: it is read again now and then.
  const [base, setBase] = useState(channel?.revision ?? 0)
  const [dirty, setDirty] = useState(false)
  const start = useRef('')
  useEffect(() => {
    if (element.current) start.current = everythingIn(element.current)
  }, [])
  const save = useMutation({
    // `revision` comes with the call, so "Keep mine" cannot send an older one.
    mutationFn: ({
      revision,
      ...body
    }: {
      name: string
      config: Record<string, unknown>
      pace?: Pace
      revision: number
    }) =>
      channel
        ? unwrap(
            api.products[':id'].channels[':channelId'].$patch({
              param: { id: productId, channelId: channel.id },
              json: { ...body, revision },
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
      flushSync(() => setDirty(false))
      onDone()
    },
  })
  // Someone else changed the channel and nothing was typed here: show theirs.
  const outdated =
    channel !== undefined &&
    !dirty &&
    !save.isPending &&
    !save.isSuccess &&
    channel.revision > base
  useEffect(() => {
    if (outdated) onReload?.()
  }, [outdated, onReload])
  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
      <UnsavedGuard dirty={dirty} />
      <form
        ref={element}
        noValidate
        onChange={(event) =>
          setDirty(everythingIn(event.currentTarget) !== start.current)
        }
        className={`${cardLook} min-w-0 space-y-4 p-4 sm:p-6`}
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          save.mutate({
            name: formValue(form, 'name'),
            config: readFields(form, 'config', kind.configFields),
            ...(withPace ? { pace: readPace(form) } : {}),
            revision: base,
          })
        }}
      >
        <SuggestedNote
          kind={kind}
          channel={channel}
          suggested={suggested}
          withPace={withPace}
        />
        <TextField
          label="Name"
          name="name"
          defaultValue={suggested.name ?? channel?.name ?? kind.label}
          error={errorFor(save.error, 'name')}
        />
        <FieldInputs
          group="config"
          fields={kind.configFields}
          values={{ ...channel?.config, ...suggested.config }}
          last4={channel?.secret_last4}
          errorFor={(name) => errorFor(save.error, name)}
        />
        {withPace ? (
          <PaceFields
            pace={channel.pace}
            suggested={suggested.pace}
            error={errorFor(save.error, 'pace')}
          />
        ) : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? 'Checking…' : channel ? 'Save' : 'Connect'}
          </Button>
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
        </div>
        <EditConflict
          what="channel"
          error={save.error}
          onLoad={async () => {
            await readAgain(channelsQuery(productId))
            onReload?.()
          }}
          onKeep={(revision) => {
            flushSync(() => setBase(revision))
            element.current?.requestSubmit()
          }}
        />
        {conflictOf(save.error) ? null : (
          <ErrorLine message={errorFor(save.error, null)} />
        )}
      </form>
      <aside className="space-y-2">
        <h2 className="text-base font-semibold">About {kind.label}</h2>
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
        <p className="text-muted">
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
}: {
  productId: string
  kind: Kind
  channel: Channel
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
    <form
      noValidate
      className="space-y-4"
      onChange={(event) => {
        const form = event.currentTarget
        setProblem(null)
        setMessage((current) => readMessage(form, kind.messageFields, current))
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
      <p className="text-muted">
        Sends one message with a sample event and user, to check the credentials
        and the format. It is not on Messages and is not retried.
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
          problem?.name === name ? problem.message : errorFor(send.error, name)
        }
        onChange={setMessage}
      />
      <Button type="submit" disabled={send.isPending}>
        {send.isPending ? 'Sending…' : 'Send test'}
      </Button>
      <ErrorLine message={errorFor(send.error, null)} />
      {result ? (
        result.ok ? (
          <p role="status" className="font-medium text-good">
            Sent.
          </p>
        ) : (
          <div role="alert" className="text-bad">
            <p className="font-medium">Not sent: {result.reason}</p>
            {result.detail ? (
              <p className="mt-1 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                {result.detail}
              </p>
            ) : null}
          </div>
        )
      ) : null}
    </form>
  )
}

/** The provider's templates, read only: they are written and approved there. */
function TemplatesPanel({
  productId,
  channel,
}: {
  productId: string
  channel: Channel
}) {
  const [search, setSearch] = useState('')
  const list = useQuery(templatesQuery(productId, channel.id))
  const wanted = search.trim().toLowerCase()
  const shown =
    list.data?.templates.filter((item) =>
      item.name.toLowerCase().includes(wanted),
    ) ?? []
  return (
    <div className="space-y-4">
      <Button
        variant="quiet"
        disabled={list.isFetching}
        onClick={() => list.refetch()}
      >
        {list.isFetching ? 'Loading…' : 'Refresh'}
      </Button>
      {list.isPending ? <SkeletonRows /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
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
          <p>
            To use one, choose it in a rule.{' '}
            {list.data.manage_url ? (
              <a
                href={list.data.manage_url}
                target="_blank"
                rel="noreferrer"
                className={linkLook}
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
            <p className="text-muted">
              Only the first {list.data.templates.length} are shown.
            </p>
          ) : null}
          {shown.length === 0 && wanted !== '' ? (
            <NoMatches onClear={() => setSearch('')}>
              No template has this in its name.
            </NoMatches>
          ) : null}
          <ul className="divide-y divide-line">
            {shown.map((template) => (
              <li key={template.id} className="space-y-2 py-4">
                <div className="flex items-center justify-between gap-4">
                  <p className="min-w-0">
                    <span className="font-mono text-sm">{template.name}</span>{' '}
                    <span className="text-muted">
                      {[template.language, template.category]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </p>
                  <TemplateStatus status={template.status} />
                </div>
                {template.problem ? (
                  <p className="text-bad">{template.problem}</p>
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
      <p className={labelLook}>{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 rounded-md border border-line bg-page px-3 py-2 font-mono text-xs break-all">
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
}: {
  productId: string
  channel: Channel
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
    <div className="space-y-4">
      {data ? <p>{data.does}</p> : null}
      {info.isError ? <ErrorLine message={info.error.message} /> : null}
      {data ? (
        <>
          {data.missing ? (
            <Nudge tone="info" title={data.missing}>
              <ButtonLink to={editChannelPath(productId, channel.id)}>
                Edit the channel
              </ButtonLink>
            </Nudge>
          ) : null}
          <ol className="list-decimal space-y-1 pl-5">
            {data.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <CopyRow label="Callback URL" value={data.url} />
          {data.token === null ? null : (
            <CopyRow label="Verify token" value={data.token} />
          )}
          <p className="text-muted">
            {data.last_received_at
              ? `Last update received ${formatTime(data.last_received_at)}.`
              : 'No update received yet. One arrives after the next message is delivered.'}
          </p>
          {data.last_received_at ? null : (
            <p className="text-muted">{data.if_silent}</p>
          )}
        </>
      ) : null}
      <Button
        variant="quiet"
        disabled={info.isFetching}
        onClick={() => info.refetch()}
      >
        {info.isFetching ? 'Checking…' : 'Check again'}
      </Button>
    </div>
  )
}

const kindsQuery = {
  queryKey: ['channel-kinds'] as const,
  queryFn: () => unwrap(api['channel-kinds'].$get()),
}

function channelsQuery(productId: string) {
  return {
    queryKey: channelsKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  }
}

/** What to have at hand before the form, and where to find each thing. */
function WhatYouNeed({ items }: { items: SetupItem[] }) {
  return (
    <ol className={`${cardLook} divide-y divide-line`}>
      {items.map((item) => (
        <li
          key={item.need}
          className="gap-4 px-4 py-3 sm:grid sm:grid-cols-[16rem_minmax(0,1fr)] sm:px-6"
        >
          <p className="font-medium">{item.need}</p>
          <p>
            {item.where}{' '}
            {item.url ? (
              <a
                href={item.url}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open the page for: ${item.need}`}
                className={linkLook}
              >
                Open
              </a>
            ) : null}
          </p>
        </li>
      ))}
    </ol>
  )
}

/** `/channels/new` picks a kind; `/channels/new/:kind` says what it needs and connects it. */
export function ConnectPage() {
  const productId = useProductId()
  const { kind: name } = useParams()
  const navigate = useNavigate()
  const toast = useToast()
  const kinds = useQuery(kindsQuery)
  const list: Kind[] = kinds.data?.kinds ?? []
  const kind = list.find((item) => item.kind === name)
  const channels = `/products/${productId}/channels`
  const home = useFromHome()
  const setup = kind?.setup ?? []
  if (kinds.data && name && !kind) {
    return <Navigate to={`${channels}/new`} replace />
  }
  return (
    <section className="space-y-6">
      <PageHeader title={kind ? `Connect ${kind.label}` : 'Connect a channel'}>
        {kind ? null : 'First choose how Catalyst sends your messages.'}
      </PageHeader>
      {kinds.isPending ? <SkeletonRows /> : null}
      {kinds.isError ? (
        <ErrorState
          message={kinds.error.message}
          onRetry={() => kinds.refetch()}
        />
      ) : null}
      {kind && setup.length > 0 ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">
            What you need and where to find it
          </h2>
          <WhatYouNeed items={setup} />
        </section>
      ) : null}
      {kind ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">Fill in and check</h2>
          <ChannelForm
            productId={productId}
            kind={kind}
            onDone={() => {
              toast('Channel connected')
              navigate(home ? homePath(productId) : channels)
            }}
            onCancel={() =>
              navigate(`${channels}/new`, { state: home ? fromHome : null })
            }
          />
        </section>
      ) : (
        <>
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {list.map((item) => (
              <li key={item.kind}>
                <Link
                  to={`${channels}/new/${encodeURIComponent(item.kind)}`}
                  state={home ? fromHome : null}
                  className="block h-full rounded-lg border border-line bg-card p-4 hover:border-accent"
                >
                  <span className="block font-semibold">{item.label}</span>
                  <span className="mt-1 block text-muted">
                    {item.recipientTrait
                      ? `Sends to each user's ${item.recipientTrait}`
                      : 'Sends to one address of yours'}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          <ButtonLink to={home ? homePath(productId) : channels}>
            Cancel
          </ButtonLink>
        </>
      )}
    </section>
  )
}

/** `/channels/:channelId/edit` */
export function ChannelEditPage() {
  const productId = useProductId()
  const { channelId } = useParams()
  const navigate = useNavigate()
  // A new key makes a new form, filled in from the channel as it is now.
  const [reloads, setReloads] = useState(0)
  const reload = useCallback(() => setReloads((count) => count + 1), [])
  const toast = useToast()
  const kinds = useQuery(kindsQuery)
  const list = useQuery(channelsQuery(productId))
  const channels: Channel[] = list.data?.channels ?? []
  const kindList: Kind[] = kinds.data?.kinds ?? []
  const channel = channels.find((item) => item.id === channelId)
  const kind = kindList.find((item) => item.kind === channel?.kind)
  const home = useFromHome()
  const back = home ? homePath(productId) : `/products/${productId}/channels`
  const failed = list.error ?? kinds.error
  if (list.isPending || kinds.isPending) return <SkeletonRows />
  if (failed) {
    return (
      <ErrorState
        message={failed.message}
        onRetry={() => {
          void list.refetch()
          void kinds.refetch()
        }}
      />
    )
  }
  if (!channel || !kind) {
    return (
      <EmptyState
        title="No such channel"
        action={
          <ButtonLink to={`/products/${productId}/channels`} variant="primary">
            Go to Channels
          </ButtonLink>
        }
      >
        It was removed, or this product never had it.
      </EmptyState>
    )
  }
  return (
    <section className="space-y-6">
      <PageHeader title={`Edit ${channel.name}`} />
      <ChannelForm
        key={`${channel.id} ${reloads}`}
        productId={productId}
        kind={kind}
        channel={channel}
        onReload={reload}
        onDone={() => {
          toast('Saved')
          navigate(back)
        }}
        onCancel={() => navigate(back)}
      />
    </section>
  )
}

/** What a channel's drawer shows. */
type Panel = 'test' | 'templates' | 'callback'

function ChannelCard({
  productId,
  channel,
  kind,
  kindsLoading,
}: {
  productId: string
  channel: Channel
  kind: Kind | undefined
  kindsLoading: boolean
}) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const askOnConflict = useAskOnConflict()
  const toast = useToast()
  const copyBlock = useCopyBlock(productId)
  const [panel, setPanel] = useState<Panel | null>(null)
  const remove = useMutation({
    mutationFn: () =>
      askOnConflict(channel, 'Remove', (revision) =>
        unwrap(
          api.products[':id'].channels[':channelId'].$delete({
            param: { id: productId, channelId: channel.id },
            query: { revision: String(revision) },
          }),
        ),
      ),
    onSuccess: (done) => {
      if (done) toast('Channel removed')
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: channelsKey(productId) }),
  })
  const askRemove = async () => {
    const yes = await confirm({
      title: `Remove "${channel.name}"?`,
      body: 'Rules and flows that send through it will stop sending.',
      confirm: 'Remove',
    })
    if (yes) remove.mutate()
  }
  const editPath = editChannelPath(productId, channel.id)
  const broken = channel.status === 'error'
  const items: MenuItem[] = kind
    ? [
        {
          label: 'Copy for agent',
          onSelect: () =>
            copyBlock(
              channelTask(
                channel,
                buildChannelPrompt({
                  origin: window.location.origin,
                  productId,
                  channel,
                  kind,
                }),
              ),
            ),
        },
        { label: 'Edit', to: editPath },
        ...(broken
          ? [{ label: 'Send test', onSelect: () => setPanel('test') }]
          : []),
        ...(kind.templates
          ? [{ label: 'Templates', onSelect: () => setPanel('templates') }]
          : []),
        ...(kind.callback
          ? [
              {
                label: 'Delivery updates',
                onSelect: () => setPanel('callback'),
              },
            ]
          : []),
      ]
    : [missingKindItem(kindsLoading)]
  return (
    <li className={`${cardLook} space-y-3 p-4`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold">
            {channel.name}{' '}
            <span className="font-normal text-muted">
              · {channel.kind_label}
            </span>
          </h2>
          <ConfigSummary channel={channel} kind={kind} />
          <p className="mt-0.5 text-xs text-muted">
            {channel.last_sent_at
              ? `Last message sent ${formatTime(channel.last_sent_at)}`
              : 'No message sent yet'}
          </p>
          {paceSentence(channel.pace) ? (
            <p className="mt-0.5 text-xs text-muted">
              {paceSentence(channel.pace)}
            </p>
          ) : null}
        </div>
        <StatusBadge tone={broken ? 'bad' : 'good'}>
          {broken ? 'Error' : 'Working'}
        </StatusBadge>
      </div>
      {broken ? (
        <Callout tone="bad" role="alert">
          {channel.status_reason ?? 'This channel stopped working.'}
        </Callout>
      ) : null}
      <div className="flex gap-2">
        {!kind ? null : broken ? (
          <ButtonLink to={editPath}>Reconnect</ButtonLink>
        ) : (
          <Button variant="quiet" onClick={() => setPanel('test')}>
            Send test
          </Button>
        )}
        <RowMenu
          of={channel.name}
          items={[
            ...items,
            {
              label: 'Remove',
              disabled: remove.isPending,
              onSelect: askRemove,
            },
          ]}
        />
      </div>
      <ErrorLine message={errorFor(remove.error, null)} />
      {panel && kind ? (
        <Drawer
          title={
            {
              test: `Send a test with ${channel.name}`,
              templates: `Templates of ${channel.name}`,
              callback: `Delivery updates for ${channel.name}`,
            }[panel]
          }
          onClose={() => setPanel(null)}
        >
          {panel === 'test' ? (
            <TestForm productId={productId} kind={kind} channel={channel} />
          ) : panel === 'templates' ? (
            <TemplatesPanel productId={productId} channel={channel} />
          ) : (
            <CallbackPanel productId={productId} channel={channel} />
          )}
        </Drawer>
      ) : null}
    </li>
  )
}

export function ChannelsPage() {
  const productId = useProductId()
  const kinds = useQuery(kindsQuery)
  const list = useQuery(channelsQuery(productId))
  const kindList: Kind[] = kinds.data?.kinds ?? []
  const channels: Channel[] = list.data?.channels ?? []
  const connectButton = (
    <ButtonLink to={`/products/${productId}/channels/new`} variant="primary">
      Connect a channel
    </ButtonLink>
  )

  return (
    <section className="space-y-6">
      <PageHeader
        title="Channels"
        actions={channels.length > 0 ? connectButton : null}
      >
        Where Catalyst sends your messages, with your own provider's
        credentials.
      </PageHeader>
      {list.isPending ? <SkeletonRows /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {kinds.isError ? (
        <ErrorState
          message={kinds.error.message}
          onRetry={() => kinds.refetch()}
        />
      ) : null}
      {list.data && channels.length === 0 ? (
        <EmptyState title="No channels yet" action={connectButton}>
          A channel is how Catalyst sends a message: a kind and your own
          credentials for it. Rules and flows send through the channels you
          connect here.
        </EmptyState>
      ) : null}
      {channels.length > 0 ? (
        <ul className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {channels.map((channel) => (
            <ChannelCard
              key={channel.id}
              productId={productId}
              channel={channel}
              kind={kindList.find((kind) => kind.kind === channel.kind)}
              kindsLoading={kinds.isPending}
            />
          ))}
        </ul>
      ) : null}
      {list.data ? (
        <AskAgent
          productId={productId}
          task={connectChannelTask()}
          heading="h2"
        />
      ) : null}
    </section>
  )
}
