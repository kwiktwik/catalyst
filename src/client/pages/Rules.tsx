import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import {
  inputValue,
  templateOf,
  templateProblem,
} from '../../worker/channels/templates'
import type { ChannelTemplate, Field } from '../../worker/channels/types'
import { buildRulePrompt } from '../agent-prompt'
import { api, unwrap } from '../api'
import {
  MessageEditor,
  messageProblem,
  readMessage,
  TemplateNudge,
  TemplatePreview,
  templatesQuery,
} from '../message-editor'
import {
  Button,
  CopyButton,
  copyToClipboard,
  EmptyState,
  ErrorLine,
  errorFor,
  MissingKindNote,
} from '../ui'
import { useProductId } from './Product'

/**
 * The Rules screen: the list, and the editor. The message fields come from the
 * chosen channel's kind (`messageFields`), drawn by the same form component
 * as the Channels screen; this file names no kind.
 */

type Kind = {
  kind: string
  label: string
  recipientTrait: string | null
  messageFields: Field[]
  /** The provider's templates can be listed. */
  templates?: boolean
}

type Channel = {
  id: string
  name: string
  kind: string
  kind_label: string
  status: 'ok' | 'error'
  status_reason: string | null
}

type SeenEventName = {
  name: string
  first_seen_at: string
  last_seen_at: string
}

type Op =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'exists'
  | 'not_exists'

type Condition = { path: string; op: Op; value?: string | number | boolean }

type Rule = {
  id: string
  name: string
  event_name: string
  conditions: Condition[]
  wait_seconds: number
  unless_event: string | null
  channel_id: string
  channel: { name: string; kind: string } | null
  message: Record<string, unknown>
  enabled: boolean
}

type ValueType = 'text' | 'number' | 'true' | 'false'

/** One row of the conditions builder, as typed. */
type Row = { key: number; path: string; op: Op; text: string; type: ValueType }

const opLabels: { op: Op; label: string }[] = [
  { op: 'eq', label: 'is' },
  { op: 'neq', label: 'is not' },
  { op: 'gt', label: 'is more than' },
  { op: 'gte', label: 'is at least' },
  { op: 'lt', label: 'is less than' },
  { op: 'lte', label: 'is at most' },
  { op: 'contains', label: 'contains' },
  { op: 'exists', label: 'is set' },
  { op: 'not_exists', label: 'is not set' },
]

const numericOps: Op[] = ['gt', 'gte', 'lt', 'lte']
const valuelessOps: Op[] = ['exists', 'not_exists']
const maxConditions = 10

const inputLook =
  'rounded-md border border-[#cfc6b8] bg-white px-3 py-2 text-[#1c1915] outline-none focus:border-[#1c1915]'

const panel =
  'space-y-5 rounded-lg border border-[#ddd4c5] bg-white/60 p-6 text-left'

let rowKey = 0

type WaitUnit = 'minutes' | 'hours' | 'days'

const unitSeconds: Record<WaitUnit, number> = {
  minutes: 60,
  hours: 3600,
  days: 86_400,
}

/** A stored wait as the editor shows it: the largest unit it is a whole number of. */
function waitOf(seconds: number): { amount: string; unit: WaitUnit } {
  if (seconds === 0) return { amount: '0', unit: 'minutes' }
  for (const unit of ['days', 'hours'] as const) {
    if (seconds % unitSeconds[unit] === 0) {
      return { amount: String(seconds / unitSeconds[unit]), unit }
    }
  }
  return { amount: String(seconds / 60), unit: 'minutes' }
}

/** The wait as the API takes it. Text that is not a number is sent as it is, so the server names the problem. */
function waitSecondsOf(amount: string, unit: WaitUnit): number | string {
  const text = amount.trim()
  if (text === '') return 0
  const number = Number(text)
  return Number.isFinite(number) ? Math.round(number * unitSeconds[unit]) : text
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/** "at once", "after 2 hours", "after 1 day 6 hours". */
export function waitLabel(seconds: number): string {
  if (seconds <= 0) return 'at once'
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const parts = [
    days ? plural(days, 'day') : '',
    hours ? plural(hours, 'hour') : '',
    minutes ? plural(minutes, 'minute') : '',
    rest ? plural(rest, 'second') : '',
  ].filter(Boolean)
  return `after ${parts.join(' ')}`
}

function rowOf(condition: Condition): Row {
  const value = condition.value
  const type: ValueType =
    typeof value === 'number'
      ? 'number'
      : typeof value === 'boolean'
        ? value
          ? 'true'
          : 'false'
        : 'text'
  return {
    key: ++rowKey,
    path: condition.path,
    op: condition.op,
    text:
      typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : '',
    type,
  }
}

/** A row as the API takes it. A number that does not parse is sent as text, so the server names the problem. */
function conditionOf(row: Row): Condition {
  const path = row.path.trim()
  if (valuelessOps.includes(row.op)) return { path, op: row.op }
  const type = numericOps.includes(row.op) ? 'number' : row.type
  if (type === 'true') return { path, op: row.op, value: true }
  if (type === 'false') return { path, op: row.op, value: false }
  if (type === 'number') {
    const number = Number(row.text.trim())
    return {
      path,
      op: row.op,
      value:
        row.text.trim() !== '' && Number.isFinite(number) ? number : row.text,
    }
  }
  return { path, op: row.op, value: row.text }
}

export function rulesKey(productId: string) {
  return ['rules', productId] as const
}

const waitPresets: { label: string; amount: string; unit: WaitUnit }[] = [
  { label: 'Now', amount: '0', unit: 'minutes' },
  { label: '15 min', amount: '15', unit: 'minutes' },
  { label: '1 hour', amount: '1', unit: 'hours' },
  { label: '1 day', amount: '1', unit: 'days' },
  { label: '3 days', amount: '3', unit: 'days' },
]

const linkButtonPrimary =
  'inline-flex items-center justify-center rounded-md bg-[#1c1915] px-4 py-2 text-sm font-medium text-[#f3efe6] hover:bg-[#3f3830]'

const linkButtonQuiet =
  'inline-flex items-center justify-center rounded-md border border-[#cfc6b8] bg-transparent px-4 py-2 text-sm font-medium text-[#1c1915] hover:bg-[#e8e1d4]'

function ConditionRow({
  row,
  index,
  error,
  hasSuggestions,
  onChange,
  onRemove,
}: {
  row: Row
  index: number
  error: string | undefined
  hasSuggestions: boolean
  onChange: (row: Row) => void
  onRemove: () => void
}) {
  const numeric = numericOps.includes(row.op)
  const valueless = valuelessOps.includes(row.op)
  const type = numeric ? 'number' : row.type
  return (
    <li>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={`Condition ${index + 1} field`}
          list={hasSuggestions ? 'rule-condition-paths' : undefined}
          value={row.path}
          placeholder="properties.cart_value"
          onChange={(event) => onChange({ ...row, path: event.target.value })}
          className={`${inputLook} min-w-48 flex-1 font-mono text-sm`}
        />
        <select
          aria-label={`Condition ${index + 1} comparison`}
          value={row.op}
          onChange={(event) =>
            onChange({ ...row, op: event.target.value as Op })
          }
          className={`${inputLook} text-sm`}
        >
          {opLabels.map((item) => (
            <option key={item.op} value={item.op}>
              {item.label}
            </option>
          ))}
        </select>
        {valueless ? null : (
          <>
            {type === 'true' || type === 'false' ? null : (
              <input
                aria-label={`Condition ${index + 1} value`}
                value={row.text}
                inputMode={type === 'number' ? 'decimal' : undefined}
                placeholder={type === 'number' ? '1000' : 'value'}
                onChange={(event) =>
                  onChange({ ...row, text: event.target.value })
                }
                className={`${inputLook} w-36 text-sm`}
              />
            )}
            <select
              aria-label={`Condition ${index + 1} value type`}
              value={type}
              disabled={numeric}
              onChange={(event) =>
                onChange({ ...row, type: event.target.value as ValueType })
              }
              className={`${inputLook} text-sm disabled:opacity-60`}
            >
              <option value="text">Text</option>
              <option value="number">Number</option>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          </>
        )}
        <Button variant="quiet" onClick={onRemove}>
          Remove
        </Button>
      </div>
      <ErrorLine message={error} />
    </li>
  )
}

/** A clickable chip that copies a template tag to the clipboard. */
function VariableChip({ path, note }: { path: string; note?: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  const tag = `{{ ${path} }}`
  return (
    <button
      type="button"
      title={`Copy ${tag}`}
      onClick={async () => {
        if (await copyToClipboard(tag)) setCopied(true)
      }}
      className="flex w-full items-center justify-between gap-2 rounded border border-[#e8e1d4] bg-[#faf7f2] px-2 py-1 text-left font-mono text-xs text-[#1c1915] hover:border-[#1c1915] hover:bg-white"
    >
      <span className="truncate">{tag}</span>
      {copied ? (
        <span className="shrink-0 font-sans text-[11px] font-medium text-[#2f6b3a]">
          Copied
        </span>
      ) : note ? (
        <span className="shrink-0 font-sans text-[11px] text-[#6d6458]">
          {note}
        </span>
      ) : null}
    </button>
  )
}

/** The variables a person may put in a templated field, with the keys of the latest event and its user. */
function VariableList({
  properties,
  traits,
}: {
  properties: string[]
  traits: string[]
}) {
  const groups: { label: string; items: { path: string; note?: string }[] }[] =
    [
      {
        label: 'Event & product',
        items: [
          { path: 'event.name' },
          ...properties.map((key) => ({ path: `event.properties.${key}` })),
          { path: 'product.name' },
        ],
      },
      {
        label: 'User',
        items: [
          { path: 'user.id' },
          ...traits.map((key) => ({ path: `user.traits.${key}` })),
        ],
      },
      {
        label: 'Built-in',
        items: [{ path: 'unsubscribe_url', note: 'needs default' }],
      },
    ]
  return (
    <aside className="rounded-md border border-[#ddd4c5] bg-white px-4 py-3 text-sm">
      <h4 className="font-medium">Variables</h4>
      <p className="mt-1 text-xs text-[#6d6458]">
        Click to copy a tag into a message field. Add a fallback like{' '}
        <code className="font-mono">
          {'{{ user.traits.first_name | default: "there" }}'}
        </code>
        ; without one, a user missing that value is skipped.
      </p>
      <div className="mt-3 space-y-3">
        {groups.map((group) => (
          <div key={group.label}>
            <p className="mb-1 text-[11px] font-medium tracking-wide text-[#6d6458] uppercase">
              {group.label}
            </p>
            <div className="space-y-1">
              {group.items.map((item) => (
                <VariableChip
                  key={item.path}
                  path={item.path}
                  note={item.note}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      {properties.length === 0 && traits.length === 0 ? (
        <p className="mt-3 text-[11px] text-[#6d6458]">
          Any key works after{' '}
          <code className="font-mono">event.properties.</code> and{' '}
          <code className="font-mono">user.traits.</code>. Once an event
          arrives, its keys appear here.
        </p>
      ) : null}
    </aside>
  )
}

type PreviewData = {
  event: {
    event_id: string
    user_id: string
    received_at: string
    properties: Record<string, unknown>
  } | null
  user: { id: string; traits: Record<string, unknown> } | null
  fields:
    | {
        key: string
        label: string
        value: string | string[] | null
        missing: string[]
        error: string | null
      }[]
    | null
}

/** Waits until `value` has stopped changing for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return settled
}

function Preview({
  data,
  template,
  message,
}: {
  data: PreviewData | undefined
  /** The chosen template, drawn as the person will see it. */
  template: ChannelTemplate | null
  message: Record<string, unknown>
}) {
  if (template) {
    const rendered = data?.fields
      ? Object.fromEntries(data.fields.map((f) => [f.key, f.value]))
      : null
    const missing = [...new Set(data?.fields?.flatMap((f) => f.missing) ?? [])]
    const error = data?.fields?.find((f) => f.error)?.error
    return (
      <div className="space-y-3">
        <TemplatePreview
          template={template}
          textFor={(input) =>
            (rendered && inputValue(rendered, input)) ||
            inputValue(message, input)
          }
        />
        {data?.event ? (
          <p className="text-xs text-[#6d6458]">
            Filled in from the latest event of this name, from user{' '}
            <span className="font-mono">{data.event.user_id}</span>.
          </p>
        ) : (
          <p className="text-xs text-[#6d6458]">
            Values are filled in once an event of this name has arrived.
          </p>
        )}
        <ErrorLine message={error ?? undefined} />
        {missing.length > 0 ? (
          <p className="text-sm text-[#a8321f]">
            No value for{' '}
            <code className="font-mono">
              {missing.map((path) => `{{ ${path} }}`).join(', ')}
            </code>
            . This user would be skipped; add a default or a condition.
          </p>
        ) : null}
      </div>
    )
  }
  if (!data) return null
  if (!data.event || !data.fields) {
    return (
      <p className="text-sm text-[#6d6458]">
        No event of this name has arrived yet. The preview appears once one
        does.
      </p>
    )
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-[#6d6458]">
        Rendered with the latest event of this name, from user{' '}
        <span className="font-mono">{data.event.user_id}</span>.
      </p>
      {data.fields.map((field) => (
        <div key={field.key}>
          <p className="text-xs font-medium text-[#3f3830]">{field.label}</p>
          {field.error ? (
            <p className="text-sm text-[#a8321f]">{field.error}</p>
          ) : (
            <pre className="mt-1 overflow-x-auto rounded-md border border-[#ddd4c5] bg-white px-3 py-2 font-mono text-xs whitespace-pre-wrap">
              {Array.isArray(field.value)
                ? field.value.join('\n')
                : field.value || ' '}
            </pre>
          )}
          {field.missing.length > 0 ? (
            <p className="mt-1 text-sm text-[#a8321f]">
              No value for{' '}
              {field.missing.map((path, index) => (
                <span key={path}>
                  {index > 0 ? ', ' : ''}
                  <code className="font-mono">{`{{ ${path} }}`}</code>
                </span>
              ))}
              . This user would be skipped; add a default or a condition.
            </p>
          ) : null}
        </div>
      ))}
    </div>
  )
}

const otherEvent = '\u0000other'

/**
 * An event name: a dropdown of the names Catalyst has received, and
 * "Another event…" to type one that has not arrived yet.
 */
function EventPicker({
  id,
  value,
  seenEvents,
  placeholder,
  emptyLabel,
  hints,
  invalid,
  onChange,
}: {
  id: string
  value: string
  seenEvents: SeenEventName[]
  placeholder: string
  emptyLabel: string
  /** Shown while no event is set: one line for the dropdown, one for the text box. */
  hints?: { list: string; typing: string }
  invalid: boolean
  onChange: (next: string) => void
}) {
  const names = seenEvents.map((item) => item.name)
  const trimmed = value.trim()
  // `null` until the person picks a mode, so a list that loads later still shows.
  const [chosen, setTyping] = useState<boolean | null>(null)
  const typing =
    chosen ??
    (names.length === 0 || (trimmed !== '' && !names.includes(trimmed)))
  const hint =
    hints && trimmed === '' ? (
      <p className="mt-1 text-xs text-[#6d6458]">
        {typing ? hints.typing : hints.list}
      </p>
    ) : null
  if (typing) {
    return (
      <>
        <div className="mt-1 flex gap-2">
          <input
            id={id}
            value={value}
            placeholder={placeholder}
            onChange={(event) => onChange(event.target.value)}
            aria-invalid={invalid ? true : undefined}
            className={`${inputLook} min-w-0 flex-1 font-mono`}
          />
          {names.length > 0 ? (
            <Button
              variant="quiet"
              onClick={() => {
                setTyping(false)
                if (!names.includes(trimmed)) onChange('')
              }}
            >
              Choose from list
            </Button>
          ) : null}
        </div>
        {hint}
      </>
    )
  }
  return (
    <>
      <select
        id={id}
        value={value}
        onChange={(event) => {
          if (event.target.value === otherEvent) {
            setTyping(true)
            onChange('')
          } else {
            onChange(event.target.value)
          }
        }}
        aria-invalid={invalid ? true : undefined}
        className={`${inputLook} mt-1 w-full font-mono`}
      >
        <option value="">{emptyLabel}</option>
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
        <option value={otherEvent}>Another event…</option>
      </select>
      {hint}
    </>
  )
}

function RuleEditor({
  productId,
  rule,
  channels,
  kinds,
  seenEvents,
  onDone,
}: {
  productId: string
  rule: Rule | null
  channels: Channel[]
  kinds: Kind[]
  seenEvents: SeenEventName[]
  /** `warning`: saved, with something to know. */
  onDone: (warning?: string | null) => void
}) {
  const queryClient = useQueryClient()
  const [name, setName] = useState(rule?.name ?? '')
  const [eventName, setEventName] = useState(rule?.event_name ?? '')
  const [rows, setRows] = useState<Row[]>(() =>
    (rule?.conditions ?? []).map(rowOf),
  )
  const startWait = waitOf(rule?.wait_seconds ?? 0)
  const [waitAmount, setWaitAmount] = useState(startWait.amount)
  const [waitUnit, setWaitUnit] = useState<WaitUnit>(startWait.unit)
  const [unlessEvent, setUnlessEvent] = useState(rule?.unless_event ?? '')
  const [channelId, setChannelId] = useState(
    rule?.channel ? rule.channel_id : (channels[0]?.id ?? ''),
  )
  const channel = channels.find((item) => item.id === channelId)
  const kind = kinds.find((item) => item.kind === channel?.kind)
  const startMessage =
    rule && rule.channel_id === channelId ? rule.message : undefined
  const [message, setMessage] = useState<Record<string, unknown>>(
    startMessage ?? {},
  )

  const templates = useQuery({
    ...templatesQuery(productId, channelId),
    enabled: channelId !== '' && kind?.templates === true,
  })
  const template = templates.data
    ? templateOf(templates.data.templates, message)
    : null
  const [problem, setProblem] = useState<{
    name: string
    message: string
  } | null>(null)

  const draft = useSettled(
    JSON.stringify({ eventName: eventName.trim(), channelId, message }),
    400,
  )
  const preview = useQuery({
    queryKey: ['rule-preview', productId, draft],
    enabled: eventName.trim() !== '' && channelId !== '',
    queryFn: () => {
      const body = JSON.parse(draft) as {
        eventName: string
        channelId: string
        message: Record<string, unknown>
      }
      return unwrap(
        api.products[':id'].rules.preview.$post({
          param: { id: productId },
          json: {
            event_name: body.eventName,
            channel_id: body.channelId,
            message: body.message,
          },
        }),
      )
    },
  })

  const save = useMutation({
    mutationFn: (body: {
      name: string
      event_name: string
      conditions: Condition[]
      wait_seconds: number | string
      unless_event: string | null
      channel_id: string
      message: Record<string, unknown>
    }) =>
      rule
        ? unwrap(
            api.products[':id'].rules[':ruleId'].$patch({
              param: { id: productId, ruleId: rule.id },
              json: body,
            }),
          )
        : unwrap(
            api.products[':id'].rules.$post({
              param: { id: productId },
              json: { ...body, enabled: true },
            }),
          ),
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: rulesKey(productId) })
      onDone(data.warning)
    },
  })

  const fieldError = (field: string) =>
    problem?.name === field ? problem.message : errorFor(save.error, field)
  const loaded = preview.data as PreviewData | undefined
  // A field only the picker fills is noise here while it is empty.
  const previewData = loaded && {
    ...loaded,
    fields:
      loaded.fields?.filter(
        (field) =>
          field.value?.length ||
          !kind?.messageFields.find((item) => item.key === field.key)
            ?.pickerOnly,
      ) ?? null,
  }
  const trimmedEvent = eventName.trim()
  const trimmedUnless = unlessEvent.trim()
  const eventSeen = seenEvents.find((item) => item.name === trimmedEvent)
  const currentWait = waitSecondsOf(waitAmount, waitUnit)
  const waitIsZero = currentWait === 0
  const waitSummary =
    typeof currentWait === 'number' && currentWait >= 0
      ? waitLabel(currentWait)
      : 'after a wait'
  const previewProps = Object.keys(previewData?.event?.properties ?? {})
  const previewTraits = Object.keys(previewData?.user?.traits ?? {})
  const conditionPaths = [
    ...previewProps.map((key) => `properties.${key}`),
    ...previewTraits.map((key) => `traits.${key}`),
  ]

  return (
    <form
      noValidate
      className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_25rem] xl:items-start"
      onChange={(event) => {
        if (!kind) return
        const form = event.currentTarget
        setProblem(null)
        setMessage((current) => readMessage(form, kind.messageFields, current))
      }}
      onSubmit={(event) => {
        event.preventDefault()
        const whole = kind
          ? readMessage(event.currentTarget, kind.messageFields, message)
          : {}
        const found = kind
          ? messageProblem(
              templates.data,
              kind.messageFields,
              whole,
              rule?.enabled ?? true,
            )
          : null
        setProblem(found)
        if (found) return
        save.mutate({
          name,
          event_name: eventName,
          conditions: rows.map(conditionOf),
          wait_seconds: waitSecondsOf(waitAmount, waitUnit),
          unless_event: unlessEvent.trim() === '' ? null : unlessEvent,
          channel_id: channelId,
          message: whole,
        })
      }}
    >
      <div className={panel}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="font-serif text-xl">
              {rule ? `Edit ${rule.name}` : 'New rule'}
            </h3>
            <p className="mt-1 text-sm text-[#6d6458]">
              Choose the event that starts this rule, when to send, and what the
              message says.
            </p>
          </div>
          <Button variant="quiet" onClick={() => onDone()}>
            Cancel
          </Button>
        </div>

        {conditionPaths.length > 0 ? (
          <datalist id="rule-condition-paths">
            {conditionPaths.map((path) => (
              <option key={path} value={path} />
            ))}
          </datalist>
        ) : null}

        <div className="divide-y divide-[#e8e1d4]">
          <section className="space-y-4 pb-6">
            <p className="text-xs font-medium tracking-wide text-[#6d6458] uppercase">
              1. Basics
            </p>
            <div>
              <label
                htmlFor="field-name"
                className="block text-sm font-medium text-[#3f3830]"
              >
                Name
              </label>
              <input
                id="field-name"
                value={name}
                placeholder="Welcome message"
                onChange={(event) => setName(event.target.value)}
                aria-invalid={fieldError('name') ? true : undefined}
                className={`${inputLook} mt-1 w-full`}
              />
              <p className="mt-1 text-xs text-[#6d6458]">
                A short label shown on Rules and Activity.
              </p>
              <ErrorLine message={fieldError('name')} />
            </div>
          </section>

          <section className="space-y-5 py-6">
            <p className="text-xs font-medium tracking-wide text-[#6d6458] uppercase">
              2. Trigger & conditions
            </p>
            <div>
              <label
                htmlFor="field-event_name"
                className="block text-sm font-medium text-[#3f3830]"
              >
                When this event arrives
              </label>
              <EventPicker
                id="field-event_name"
                value={eventName}
                seenEvents={seenEvents}
                placeholder="signed_up"
                emptyLabel="Choose an event"
                hints={{
                  list: 'Pick one your server already sends, or choose "Another event…" to type a new name.',
                  typing: 'Type the event name your server sends.',
                }}
                invalid={fieldError('event_name') != null}
                onChange={setEventName}
              />
              {trimmedEvent === '' ? null : eventSeen ? (
                <p className="mt-1 flex items-center gap-1.5 text-xs text-[#2f6b3a]">
                  <span
                    aria-hidden="true"
                    className="inline-block h-1.5 w-1.5 rounded-full bg-[#2f6b3a]"
                  />
                  Catalyst has received{' '}
                  <code className="font-mono">{trimmedEvent}</code>.
                </p>
              ) : (
                <p className="mt-1 flex items-center gap-1.5 text-xs text-[#7a5a12]">
                  <span
                    aria-hidden="true"
                    className="inline-block h-1.5 w-1.5 rounded-full bg-[#b8861e]"
                  />
                  No <code className="font-mono">{trimmedEvent}</code> event has
                  arrived yet. You can save now and wire it up afterward.
                </p>
              )}
              <ErrorLine message={fieldError('event_name')} />
            </div>
            <fieldset>
              <legend className="text-sm font-medium text-[#3f3830]">
                And all of these hold{' '}
                <span className="font-normal text-[#6d6458]">(optional)</span>
              </legend>
              <p className="mt-1 text-xs text-[#6d6458]">
                Check the event's properties (
                <code className="font-mono">properties.cart_value</code>) or the
                user's traits (<code className="font-mono">traits.plan</code>).
              </p>
              <ul className="mt-2 space-y-2">
                {rows.map((row, index) => (
                  <ConditionRow
                    key={row.key}
                    row={row}
                    index={index}
                    hasSuggestions={conditionPaths.length > 0}
                    error={fieldError(`conditions.${index}`)}
                    onChange={(next) =>
                      setRows(
                        rows.map((item) =>
                          item.key === row.key ? next : item,
                        ),
                      )
                    }
                    onRemove={() =>
                      setRows(rows.filter((item) => item.key !== row.key))
                    }
                  />
                ))}
              </ul>
              {rows.length > 0 ? (
                <p className="mt-2 text-xs text-[#6d6458]">
                  All conditions must hold. A missing field fails every
                  comparison except "is not" and "is not set".
                </p>
              ) : null}
              <div className="mt-2">
                <Button
                  variant="quiet"
                  disabled={rows.length >= maxConditions}
                  onClick={() =>
                    setRows([
                      ...rows,
                      {
                        key: ++rowKey,
                        path: '',
                        op: 'eq',
                        text: '',
                        type: 'text',
                      },
                    ])
                  }
                >
                  Add condition
                </Button>
              </div>
              <ErrorLine message={fieldError('conditions')} />
            </fieldset>
          </section>

          <section className="space-y-4 py-6">
            <p className="text-xs font-medium tracking-wide text-[#6d6458] uppercase">
              3. Timing & cancellation
            </p>
            <div className="grid gap-5 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="field-wait_seconds"
                  className="block text-sm font-medium text-[#3f3830]"
                >
                  Wait before sending
                </label>
                <div className="mt-1 flex gap-2">
                  <input
                    id="field-wait_seconds"
                    value={waitAmount}
                    inputMode="decimal"
                    placeholder="0"
                    onChange={(event) => setWaitAmount(event.target.value)}
                    aria-invalid={fieldError('wait_seconds') ? true : undefined}
                    className={`${inputLook} w-28`}
                  />
                  <select
                    aria-label="Wait unit"
                    value={waitUnit}
                    onChange={(event) =>
                      setWaitUnit(event.target.value as WaitUnit)
                    }
                    className={inputLook}
                  >
                    <option value="minutes">minutes</option>
                    <option value="hours">hours</option>
                    <option value="days">days</option>
                  </select>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {waitPresets.map((preset) => {
                    const active =
                      waitAmount.trim() === preset.amount &&
                      waitUnit === preset.unit
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => {
                          setWaitAmount(preset.amount)
                          setWaitUnit(preset.unit)
                        }}
                        className={`rounded-full border px-2.5 py-0.5 text-xs ${active ? 'border-[#1c1915] bg-[#1c1915] text-[#f3efe6]' : 'border-[#cfc6b8] bg-white text-[#3f3830] hover:border-[#1c1915]'}`}
                      >
                        {preset.label}
                      </button>
                    )
                  })}
                </div>
                <p className="mt-2 text-xs text-[#6d6458]">
                  0 sends at once. Up to 30 days. The message, the channel and
                  whether the rule is on are read when the wait ends.
                </p>
                <ErrorLine message={fieldError('wait_seconds')} />
              </div>
              <div>
                <label
                  htmlFor="field-unless_event"
                  className="block text-sm font-medium text-[#3f3830]"
                >
                  Unless this event happens{' '}
                  <span className="font-normal text-[#6d6458]">(optional)</span>
                </label>
                <EventPicker
                  id="field-unless_event"
                  value={unlessEvent}
                  seenEvents={seenEvents}
                  placeholder="order_paid"
                  emptyLabel="No cancelling event"
                  invalid={fieldError('unless_event') != null}
                  onChange={setUnlessEvent}
                />
                <p className="mt-1 text-xs text-[#6d6458]">
                  Nothing is sent if the same user does this event after the one
                  that started the rule, by the time the message is due.
                </p>
                <ErrorLine message={fieldError('unless_event')} />
              </div>
            </div>
            {trimmedUnless !== '' && waitIsZero ? (
              <p className="rounded-md bg-[#f3e8c8]/70 px-3 py-2 text-xs text-[#7a5a12]">
                Wait is 0, so this rule sends immediately. Add a wait if you
                want time for <code className="font-mono">{trimmedUnless}</code>{' '}
                to cancel it first.
              </p>
            ) : null}
          </section>

          <section className="space-y-5 pt-6">
            <p className="text-xs font-medium tracking-wide text-[#6d6458] uppercase">
              4. Channel & message
            </p>
            <div>
              <label
                htmlFor="field-channel_id"
                className="block text-sm font-medium text-[#3f3830]"
              >
                Send through
              </label>
              <select
                id="field-channel_id"
                value={channelId}
                onChange={(event) => {
                  const next = event.target.value
                  setChannelId(next)
                  setMessage(
                    rule && rule.channel_id === next ? rule.message : {},
                  )
                }}
                aria-invalid={fieldError('channel_id') ? true : undefined}
                className={`${inputLook} mt-1 w-full`}
              >
                {channelId === '' ? (
                  <option value="">Choose a channel</option>
                ) : null}
                {channels.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} ({item.kind_label})
                  </option>
                ))}
              </select>
              {channels.length === 0 ? (
                <p className="mt-1 text-sm text-[#a8321f]">
                  {rule && !rule.channel
                    ? 'The channel this rule used was removed, and no other is connected.'
                    : 'No channel is connected.'}{' '}
                  <Link
                    to={`/products/${productId}/channels`}
                    className="underline underline-offset-2"
                  >
                    Connect one on Channels
                  </Link>
                  .
                </p>
              ) : rule && !rule.channel ? (
                <p className="mt-1 text-sm text-[#a8321f]">
                  The channel this rule used was removed. Choose another.
                </p>
              ) : channel?.status === 'error' ? (
                <p className="mt-1 text-sm text-[#a8321f]">
                  This channel has an error and cannot send right now.{' '}
                  <Link
                    to={`/products/${productId}/channels`}
                    className="underline underline-offset-2"
                  >
                    Reconnect it on Channels
                  </Link>
                  .
                </p>
              ) : null}
              {kind?.recipientTrait ? (
                <p className="mt-1 text-xs text-[#6d6458]">
                  Sends to each user's{' '}
                  <code className="font-mono">{kind.recipientTrait}</code>{' '}
                  trait. A user without one is skipped.
                </p>
              ) : null}
              <ErrorLine message={fieldError('channel_id')} />
            </div>
            {kind ? (
              <div className="space-y-4">
                <h4 className="text-sm font-medium text-[#3f3830]">Message</h4>
                <MessageEditor
                  key={channelId}
                  productId={productId}
                  channelId={channelId}
                  fields={kind.messageFields}
                  hasTemplates={kind.templates === true}
                  message={message}
                  startMessage={startMessage}
                  errorFor={fieldError}
                  onChange={setMessage}
                />
              </div>
            ) : null}
          </section>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t border-[#e8e1d4] pt-5">
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : rule ? 'Save' : 'Create rule'}
          </Button>
          <Button variant="quiet" onClick={() => onDone()}>
            Cancel
          </Button>
          {rule ? null : (
            <span className="text-xs text-[#6d6458]">
              New rules start turned on.
            </span>
          )}
        </div>
        <ErrorLine message={errorFor(save.error, null)} />
      </div>

      <div className="space-y-4 xl:sticky xl:top-20">
        <div className="rounded-lg border border-[#ddd4c5] bg-white px-4 py-3 text-sm text-[#3f3830]">
          <p className="mb-1 text-[11px] font-medium tracking-wide text-[#6d6458] uppercase">
            Live summary
          </p>
          <p>
            When{' '}
            <span className="font-mono font-medium text-[#1c1915]">
              {trimmedEvent || 'an event'}
            </span>{' '}
            arrives, {conditionSummary(rows.length)}, send through{' '}
            <span className="font-medium text-[#1c1915]">
              {channel?.name ?? 'a channel'}
            </span>{' '}
            <span className="font-medium text-[#1c1915]">{waitSummary}</span>
            {trimmedUnless ? (
              <>
                , unless{' '}
                <span className="font-mono font-medium text-[#1c1915]">
                  {trimmedUnless}
                </span>{' '}
                happens first
              </>
            ) : null}
            .
          </p>
        </div>

        {kind ? (
          <>
            <div className="rounded-lg border border-dashed border-[#cfc6b8] bg-white/70 px-4 py-3">
              <h4 className="mb-2 text-sm font-medium text-[#3f3830]">
                Preview
              </h4>
              {trimmedEvent === '' && !template ? (
                <p className="text-sm text-[#6d6458]">
                  Enter the event name to see a preview.
                </p>
              ) : preview.isError ? (
                <ErrorLine message={preview.error.message} />
              ) : (
                <Preview
                  data={trimmedEvent === '' ? undefined : previewData}
                  template={template}
                  message={message}
                />
              )}
            </div>
            <VariableList properties={previewProps} traits={previewTraits} />
          </>
        ) : null}
      </div>
    </form>
  )
}

function conditionSummary(count: number): string {
  if (count === 0) return 'every time'
  return count === 1 ? '1 condition' : `${count} conditions`
}

/** Copy for agent on a rule row, built only once the rule's channel kind is known. */
function RuleCopyButton({
  productId,
  rule,
  kinds,
  kindsLoading,
}: {
  productId: string
  rule: Rule
  kinds: Kind[]
  kindsLoading: boolean
}) {
  const kind = rule.channel
    ? kinds.find((item) => item.kind === rule.channel?.kind)
    : null
  if (kind === undefined) return <MissingKindNote loading={kindsLoading} />
  return (
    <CopyButton
      variant="quiet"
      label="Copy for agent"
      text={buildRulePrompt({
        origin: window.location.origin,
        productId,
        rule,
        kind,
      })}
    />
  )
}

/** One clear "what to do next" strip above the rules list. */
function NextStepBanner({
  productId,
  rules,
  channels,
  seenNames,
  eventsLoaded,
}: {
  productId: string
  rules: Rule[]
  channels: Channel[]
  seenNames: Set<string>
  eventsLoaded: boolean
}) {
  // With no channel at all, no rule can send and the editor has none to pick.
  if (channels.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e3b8ad] bg-[#f6dcd5]/60 px-4 py-3 text-sm text-[#a8321f]">
        <div>
          <p className="font-medium">No channel is connected.</p>
          <p className="mt-0.5">
            A rule sends through a channel. Connect one, then choose it on each
            rule below.
          </p>
        </div>
        <Link
          to={`/products/${productId}/channels`}
          className={linkButtonQuiet}
        >
          Connect a channel
        </Link>
      </div>
    )
  }

  const active = rules.filter((rule) => rule.enabled)
  if (active.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#ddd4c5] bg-white/60 px-4 py-3 text-sm text-[#3f3830]">
        <p>All rules are turned off. Turn one on to start sending messages.</p>
      </div>
    )
  }

  const removedCount = active.filter((rule) => !rule.channel).length
  if (removedCount > 0) {
    return (
      <div className="rounded-lg border border-[#e3b8ad] bg-[#f6dcd5]/60 px-4 py-3 text-sm text-[#a8321f]">
        <p className="font-medium">
          {removedCount === 1
            ? '1 active rule has a removed channel.'
            : `${removedCount} active rules have removed channels.`}
        </p>
        <p className="mt-0.5">
          Edit the rule below to choose another channel so it can send again.
        </p>
      </div>
    )
  }

  const brokenCount = active.filter(
    (rule) =>
      channels.find((channel) => channel.id === rule.channel_id)?.status ===
      'error',
  ).length
  if (brokenCount > 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e3b8ad] bg-[#f6dcd5]/60 px-4 py-3 text-sm text-[#a8321f]">
        <div>
          <p className="font-medium">
            {brokenCount === 1
              ? '1 active rule uses a channel with an error.'
              : `${brokenCount} active rules use channels with errors.`}
          </p>
          <p className="mt-0.5">
            Reconnect the channel before this rule can deliver messages.
          </p>
        </div>
        <Link
          to={`/products/${productId}/channels`}
          className={linkButtonQuiet}
        >
          Open Channels
        </Link>
      </div>
    )
  }

  if (eventsLoaded) {
    const waiting = active.filter((rule) => !seenNames.has(rule.event_name))
    if (waiting.length > 0) {
      return (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e5d29c] bg-[#f3e8c8]/60 px-4 py-3 text-sm text-[#7a5a12]">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              {waiting.length === 1
                ? '1 active rule is waiting for its event to arrive.'
                : `${waiting.length} active rules are waiting for their events to arrive.`}
            </p>
            <p className="mt-0.5">
              Click <strong>Copy for agent</strong> on a rule to get the exact
              event and trait calls for your app, or open Setup to wire
              everything at once.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Link
              to={`/products/${productId}/setup`}
              className={linkButtonQuiet}
            >
              Open Setup
            </Link>
          </div>
        </div>
      )
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#ddd4c5] bg-white/60 px-4 py-3 text-sm text-[#3f3830]">
      <p>
        Active rules are ready to match incoming events. Check Activity to see
        sent, scheduled, skipped, or failed messages.
      </p>
      <Link
        to={`/products/${productId}/activity`}
        className="shrink-0 font-medium underline decoration-[#cfc6b8] underline-offset-2 hover:decoration-[#1c1915]"
      >
        Open Activity
      </Link>
    </div>
  )
}

function StepPill({
  number,
  label,
  state,
}: {
  number: number
  label: string
  state: 'done' | 'current' | 'next'
}) {
  const dot =
    state === 'done'
      ? 'bg-[#2f6b3a] text-[#f3efe6]'
      : state === 'current'
        ? 'bg-[#1c1915] text-[#f3efe6]'
        : 'bg-[#e8e1d4] text-[#6d6458]'
  const text =
    state === 'next' ? 'text-[#6d6458]' : 'font-medium text-[#1c1915]'
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <span
        className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-xs font-medium ${dot}`}
      >
        {number}
      </span>
      <span className={text}>{label}</span>
    </span>
  )
}

export function RulesPage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState<Rule | 'new' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const list = useQuery({
    queryKey: rulesKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })
  const channelList = useQuery({
    queryKey: ['channels', productId],
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const kinds = useQuery({
    queryKey: ['channel-kinds'],
    queryFn: () => unwrap(api['channel-kinds'].$get()),
  })
  const eventNames = useQuery({
    queryKey: ['event-names', productId],
    queryFn: () =>
      unwrap(
        api.products[':id']['event-names'].$get({ param: { id: productId } }),
      ),
  })
  const toggle = useMutation({
    mutationFn: (rule: Rule) =>
      unwrap(
        api.products[':id'].rules[':ruleId'].$patch({
          param: { id: productId, ruleId: rule.id },
          json: { enabled: !rule.enabled },
        }),
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: rulesKey(productId) }),
  })
  const remove = useMutation({
    mutationFn: (ruleId: string) =>
      unwrap(
        api.products[':id'].rules[':ruleId'].$delete({
          param: { id: productId, ruleId },
        }),
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: rulesKey(productId) }),
  })

  const rules: Rule[] = list.data?.rules ?? []
  const channels: Channel[] = channelList.data?.channels ?? []
  const kindList: Kind[] = kinds.data?.kinds ?? []
  const seenEvents: SeenEventName[] = eventNames.data?.event_names ?? []
  const seenNames = new Set(seenEvents.map((item) => item.name))
  const ready = list.data != null && channelList.data != null
  const noChannels = channelList.data != null && channels.length === 0
  // The templates behind the rules that are on, to say which would fail now.
  const checked = channels.filter(
    (channel) =>
      kindList.find((kind) => kind.kind === channel.kind)?.templates &&
      rules.some((rule) => rule.enabled && rule.channel_id === channel.id),
  )
  const templateLists = useQueries({
    queries: checked.map((channel) => templatesQuery(productId, channel.id)),
  })
  const problemOf = (rule: Rule): string | null => {
    if (!rule.enabled) return null
    const at = checked.findIndex((channel) => channel.id === rule.channel_id)
    const list = templateLists[at]?.data
    const fields = kindList.find(
      (kind) => kind.kind === rule.channel?.kind,
    )?.messageFields
    if (!list || list.problem || !fields) return null
    const template = templateOf(list.templates, rule.message)
    if (!template && list.truncated) return null
    return templateProblem(template, fields, rule.message)?.message ?? null
  }
  const newButton = (
    <Button
      disabled={noChannels}
      onClick={() => {
        setNotice(null)
        setEditing('new')
      }}
    >
      New rule
    </Button>
  )

  return (
    <section>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="font-serif text-2xl">Rules</h2>
          <p className="mt-1 text-sm text-[#6d6458]">
            Decide which incoming event sends a message, when it goes out, and
            on which channel.
          </p>
        </div>
        {rules.length > 0 && editing === null ? newButton : null}
      </div>
      <div className="mt-6 space-y-6">
        {list.isError ? <ErrorLine message={list.error.message} /> : null}
        {channelList.isError ? (
          <ErrorLine message={channelList.error.message} />
        ) : null}
        {notice ? (
          <p
            role="status"
            className="rounded-md bg-[#f3e8c8] px-3 py-2 text-sm text-[#7a5a12]"
          >
            {notice}
          </p>
        ) : null}
        {editing === null
          ? checked.map((channel, index) => {
              const list = templateLists[index]
              const problem = list?.data?.problem
              // A field never filled in is said in the editor; here it would nag.
              if (!list || !problem || problem.setup) return null
              return (
                <TemplateNudge
                  key={channel.id}
                  problem={problem}
                  productId={productId}
                  channelId={channel.id}
                  channelName={channel.name}
                  sameTab
                  loading={list.isFetching}
                  onRetry={() => list.refetch()}
                />
              )
            })
          : null}
        {editing !== null && ready ? (
          <RuleEditor
            key={editing === 'new' ? 'new' : editing.id}
            productId={productId}
            rule={editing === 'new' ? null : editing}
            channels={channels}
            kinds={kindList}
            seenEvents={seenEvents}
            onDone={(warning) => {
              setNotice(warning ?? null)
              setEditing(null)
            }}
          />
        ) : null}
        {editing === null && list.data && rules.length === 0 ? (
          <EmptyState
            title="No rules yet"
            action={
              <div className="space-y-6">
                <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
                  <StepPill
                    number={1}
                    label="Connect a channel"
                    state={noChannels ? 'current' : 'done'}
                  />
                  <StepPill
                    number={2}
                    label="Create a rule"
                    state={noChannels ? 'next' : 'current'}
                  />
                  <StepPill number={3} label="Send events" state="next" />
                </div>
                {noChannels ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-center gap-3">
                      <Link
                        to={`/products/${productId}/channels`}
                        className={linkButtonPrimary}
                      >
                        Connect a channel
                      </Link>
                      {newButton}
                    </div>
                    <p className="text-xs text-[#6d6458]">
                      A rule sends through a channel, so connect one first.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div>{newButton}</div>
                    <p className="text-xs text-[#6d6458]">
                      {channels.length === 1
                        ? '1 channel connected'
                        : `${channels.length} channels connected`}
                      {eventNames.data
                        ? seenEvents.length > 0
                          ? ` · ${seenEvents.length} event ${seenEvents.length === 1 ? 'name' : 'names'} seen`
                          : ' · no events received yet (you can still create a rule now)'
                        : ''}
                      .
                    </p>
                  </div>
                )}
              </div>
            }
          >
            A rule sends a message on one of your channels when an event you
            choose arrives and its conditions hold.
          </EmptyState>
        ) : null}
        {editing === null && rules.length > 0 && channelList.data ? (
          <NextStepBanner
            productId={productId}
            rules={rules}
            channels={channels}
            seenNames={seenNames}
            eventsLoaded={eventNames.data != null}
          />
        ) : null}
        {rules.length > 0 ? (
          <ul className="divide-y divide-[#ddd4c5] rounded-xl border border-[#ddd4c5] bg-white/70">
            {rules.map((rule) => {
              const matchedChannel = channels.find(
                (item) => item.id === rule.channel_id,
              )
              const kind = rule.channel
                ? kindList.find((item) => item.kind === rule.channel?.kind)
                : undefined
              const seen = seenNames.has(rule.event_name)
              return (
                <li key={rule.id} className="px-5 py-4">
                  <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between xl:gap-6">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <p className="font-medium">{rule.name}</p>
                        <span
                          className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${rule.enabled ? 'bg-[#dcebdc] text-[#2f6b3a]' : 'bg-[#e8e1d4] text-[#6d6458]'}`}
                        >
                          {rule.enabled ? 'On' : 'Off'}
                        </span>
                      </div>
                      <p className="mt-1 text-sm break-words text-[#3f3830]">
                        When{' '}
                        <span className="font-mono">{rule.event_name}</span>,{' '}
                        {conditionSummary(rule.conditions.length)}, send through{' '}
                        {rule.channel ? (
                          rule.channel.name
                        ) : (
                          <span className="text-[#a8321f]">
                            a removed channel
                          </span>
                        )}{' '}
                        {waitLabel(rule.wait_seconds)}
                        {rule.unless_event ? (
                          <>
                            , unless{' '}
                            <span className="font-mono">
                              {rule.unless_event}
                            </span>{' '}
                            happens before then
                          </>
                        ) : null}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                        {eventNames.data ? (
                          seen ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#dcebdc]/70 px-2 py-0.5 text-[#2f6b3a]">
                              <span
                                aria-hidden="true"
                                className="inline-block h-1.5 w-1.5 rounded-full bg-[#2f6b3a]"
                              />
                              Event seen
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#f3e8c8] px-2 py-0.5 text-[#7a5a12]">
                              <span
                                aria-hidden="true"
                                className="inline-block h-1.5 w-1.5 rounded-full bg-[#b8861e]"
                              />
                              Waiting for{' '}
                              <span className="font-mono">
                                {rule.event_name}
                              </span>
                            </span>
                          )
                        ) : null}
                        {kind?.recipientTrait ? (
                          <span className="rounded-full bg-[#e8e1d4] px-2 py-0.5 text-[#3f3830]">
                            Needs trait:{' '}
                            <span className="font-mono">
                              {kind.recipientTrait}
                            </span>
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <RuleCopyButton
                        productId={productId}
                        rule={rule}
                        kinds={kindList}
                        kindsLoading={kinds.isPending}
                      />
                      <Button
                        variant="quiet"
                        onClick={() => {
                          setNotice(null)
                          setEditing(rule)
                        }}
                      >
                        Edit
                      </Button>
                      <Link
                        to={`/products/${productId}/activity?rule_id=${encodeURIComponent(rule.id)}`}
                        className={linkButtonQuiet}
                      >
                        Activity
                      </Link>
                      <Button
                        variant="quiet"
                        disabled={toggle.isPending}
                        onClick={() => toggle.mutate(rule)}
                      >
                        {rule.enabled ? 'Turn off' : 'Turn on'}
                      </Button>
                      <Button
                        variant="quiet"
                        disabled={remove.isPending}
                        onClick={() => {
                          if (
                            window.confirm(
                              `Delete "${rule.name}"? Messages it has not sent yet will be skipped.`,
                            )
                          ) {
                            remove.mutate(rule.id)
                          }
                        }}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                  {!rule.channel ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md bg-[#f6dcd5]/60 px-3 py-2">
                      <p role="alert" className="text-sm text-[#a8321f]">
                        This rule's channel was removed.{' '}
                        {noChannels
                          ? 'Connect a channel, then choose it here so it can send again.'
                          : 'Choose another channel so it can send again.'}
                      </p>
                      {noChannels ? (
                        <Link
                          to={`/products/${productId}/channels`}
                          className={linkButtonQuiet}
                        >
                          Open Channels
                        </Link>
                      ) : (
                        <Button
                          variant="quiet"
                          onClick={() => {
                            setNotice(null)
                            setEditing(rule)
                          }}
                        >
                          Choose channel
                        </Button>
                      )}
                    </div>
                  ) : matchedChannel?.status === 'error' ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md bg-[#f6dcd5]/60 px-3 py-2">
                      <p role="alert" className="text-sm text-[#a8321f]">
                        Channel "{matchedChannel.name}" has an error
                        {matchedChannel.status_reason
                          ? `: ${matchedChannel.status_reason}`
                          : '.'}
                      </p>
                      <Link
                        to={`/products/${productId}/channels`}
                        className={linkButtonQuiet}
                      >
                        Fix channel
                      </Link>
                    </div>
                  ) : problemOf(rule) ? (
                    <p
                      role="alert"
                      className="mt-3 rounded-md bg-[#f6dcd5]/60 px-3 py-2 text-sm text-[#a8321f]"
                    >
                      This rule's messages will fail. {problemOf(rule)}
                    </p>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : null}
        <ErrorLine message={toggle.error?.message} />
        <ErrorLine message={remove.error?.message} />
      </div>
    </section>
  )
}
