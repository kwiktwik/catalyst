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

type Channel = { id: string; name: string; kind: string; kind_label: string }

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

function ConditionRow({
  row,
  index,
  error,
  onChange,
  onRemove,
}: {
  row: Row
  index: number
  error: string | undefined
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

/** The variables a person may put in a templated field, with the keys of the latest event and its user. */
function VariableList({
  properties,
  traits,
}: {
  properties: string[]
  traits: string[]
}) {
  const fixed = ['event.name', 'user.id', 'product.name', 'unsubscribe_url']
  const all = [
    ...fixed,
    ...properties.map((key) => `event.properties.${key}`),
    ...traits.map((key) => `user.traits.${key}`),
  ]
  return (
    <aside className="rounded-md border border-[#ddd4c5] bg-white px-4 py-3 text-sm">
      <h4 className="font-medium">Variables</h4>
      <p className="mt-1 text-xs text-[#6d6458]">
        Put one in a message as{' '}
        <code className="font-mono">{'{{ user.id }}'}</code>. Any key works
        after <code className="font-mono">event.properties.</code> and{' '}
        <code className="font-mono">user.traits.</code>. Give a fallback with{' '}
        <code className="font-mono">
          {'{{ user.traits.first_name | default: "there" }}'}
        </code>
        ; without one, a user who has no value is skipped.
      </p>
      <ul className="mt-2 space-y-0.5 font-mono text-xs">
        {all.map((path) => (
          <li key={path}>{`{{ ${path} }}`}</li>
        ))}
      </ul>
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

function RuleEditor({
  productId,
  rule,
  channels,
  kinds,
  onDone,
}: {
  productId: string
  rule: Rule | null
  channels: Channel[]
  kinds: Kind[]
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

  const names = useQuery({
    queryKey: ['event-names', productId],
    queryFn: () =>
      unwrap(
        api.products[':id']['event-names'].$get({ param: { id: productId } }),
      ),
  })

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

  return (
    <form
      noValidate
      className={panel}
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
      <h3 className="font-medium">{rule ? `Edit ${rule.name}` : 'New rule'}</h3>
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
        <ErrorLine message={fieldError('name')} />
      </div>
      <div>
        <label
          htmlFor="field-event_name"
          className="block text-sm font-medium text-[#3f3830]"
        >
          When this event arrives
        </label>
        <input
          id="field-event_name"
          list="rule-event-names"
          value={eventName}
          placeholder="signed_up"
          onChange={(event) => setEventName(event.target.value)}
          aria-invalid={fieldError('event_name') ? true : undefined}
          className={`${inputLook} mt-1 w-full font-mono`}
        />
        <datalist id="rule-event-names">
          {names.data?.event_names.map((item) => (
            <option key={item.name} value={item.name} />
          ))}
        </datalist>
        <p className="mt-1 text-xs text-[#6d6458]">
          Pick one your server already sends, or type a new name.
        </p>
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
              error={fieldError(`conditions.${index}`)}
              onChange={(next) =>
                setRows(
                  rows.map((item) => (item.key === row.key ? next : item)),
                )
              }
              onRemove={() =>
                setRows(rows.filter((item) => item.key !== row.key))
              }
            />
          ))}
        </ul>
        <div className="mt-2">
          <Button
            variant="quiet"
            disabled={rows.length >= maxConditions}
            onClick={() =>
              setRows([
                ...rows,
                { key: ++rowKey, path: '', op: 'eq', text: '', type: 'text' },
              ])
            }
          >
            Add condition
          </Button>
        </div>
        <ErrorLine message={fieldError('conditions')} />
      </fieldset>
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
            onChange={(event) => setWaitUnit(event.target.value as WaitUnit)}
            className={inputLook}
          >
            <option value="minutes">minutes</option>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </select>
        </div>
        <p className="mt-1 text-xs text-[#6d6458]">
          0 sends at once. Up to 30 days. The message, the channel and whether
          the rule is on are read when the wait ends.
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
        <input
          id="field-unless_event"
          list="rule-event-names"
          value={unlessEvent}
          placeholder="order_paid"
          onChange={(event) => setUnlessEvent(event.target.value)}
          aria-invalid={fieldError('unless_event') ? true : undefined}
          className={`${inputLook} mt-1 w-full font-mono`}
        />
        <p className="mt-1 text-xs text-[#6d6458]">
          Nothing is sent if the same user does this event after the one that
          started the rule, by the time the message is due.
        </p>
        <ErrorLine message={fieldError('unless_event')} />
      </div>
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
            setMessage(rule && rule.channel_id === next ? rule.message : {})
          }}
          aria-invalid={fieldError('channel_id') ? true : undefined}
          className={`${inputLook} mt-1 w-full`}
        >
          {channelId === '' ? <option value="">Choose a channel</option> : null}
          {channels.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} ({item.kind_label})
            </option>
          ))}
        </select>
        {rule && !rule.channel ? (
          <p className="mt-1 text-sm text-[#a8321f]">
            The channel this rule used was removed. Choose another.
          </p>
        ) : null}
        {kind?.recipientTrait ? (
          <p className="mt-1 text-xs text-[#6d6458]">
            Sends to each user's{' '}
            <code className="font-mono">{kind.recipientTrait}</code> trait. A
            user without one is skipped.
          </p>
        ) : null}
        <ErrorLine message={fieldError('channel_id')} />
      </div>
      {kind ? (
        <div className="grid gap-5 lg:grid-cols-[1fr_16rem]">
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
            <div className="rounded-md border border-dashed border-[#cfc6b8] px-4 py-3">
              <h4 className="mb-2 text-sm font-medium text-[#3f3830]">
                Preview
              </h4>
              {eventName.trim() === '' && !template ? (
                <p className="text-sm text-[#6d6458]">
                  Enter the event name to see a preview.
                </p>
              ) : preview.isError ? (
                <ErrorLine message={preview.error.message} />
              ) : (
                <Preview
                  data={eventName.trim() === '' ? undefined : previewData}
                  template={template}
                  message={message}
                />
              )}
            </div>
          </div>
          <VariableList
            properties={Object.keys(previewData?.event?.properties ?? {})}
            traits={Object.keys(previewData?.user?.traits ?? {})}
          />
        </div>
      ) : null}
      <div className="flex gap-3">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : rule ? 'Save' : 'Create rule'}
        </Button>
        <Button variant="quiet" onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
      <ErrorLine message={errorFor(save.error, null)} />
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
      <div className="flex items-center justify-between">
        <h2 className="font-serif text-2xl">Rules</h2>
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
        {noChannels && editing === null ? (
          <p className="text-sm text-[#3f3830]">
            A rule sends through a channel.{' '}
            <Link
              to={`/products/${productId}/channels`}
              className="underline underline-offset-2"
            >
              Connect a channel
            </Link>{' '}
            first.
          </p>
        ) : null}
        {editing !== null && ready ? (
          <RuleEditor
            key={editing === 'new' ? 'new' : editing.id}
            productId={productId}
            rule={editing === 'new' ? null : editing}
            channels={channels}
            kinds={kindList}
            onDone={(warning) => {
              setNotice(warning ?? null)
              setEditing(null)
            }}
          />
        ) : null}
        {editing === null && list.data && rules.length === 0 ? (
          <EmptyState title="No rules yet" action={newButton}>
            A rule sends a message on one of your channels when an event you
            choose arrives and its conditions hold.
          </EmptyState>
        ) : null}
        {rules.length > 0 ? (
          <ul className="divide-y divide-[#ddd4c5] rounded-lg border border-[#ddd4c5] bg-white/60">
            {rules.map((rule) => (
              <li key={rule.id} className="px-5 py-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="font-medium">{rule.name}</p>
                    <p className="mt-0.5 text-sm break-words text-[#6d6458]">
                      When <span className="font-mono">{rule.event_name}</span>,{' '}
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
                          <span className="font-mono">{rule.unless_event}</span>{' '}
                          happens before then
                        </>
                      ) : null}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${rule.enabled ? 'bg-[#dcebdc] text-[#2f6b3a]' : 'bg-[#e8e1d4] text-[#6d6458]'}`}
                  >
                    {rule.enabled ? 'On' : 'Off'}
                  </span>
                </div>
                {problemOf(rule) ? (
                  <p
                    role="alert"
                    className="mt-3 rounded-md bg-[#f6dcd5]/60 px-3 py-2 text-sm text-[#a8321f]"
                  >
                    This rule's messages will fail. {problemOf(rule)}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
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
              </li>
            ))}
          </ul>
        ) : null}
        <ErrorLine message={toggle.error?.message} />
        <ErrorLine message={remove.error?.message} />
      </div>
    </section>
  )
}
