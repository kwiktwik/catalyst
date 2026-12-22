import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import {
  filledPart,
  inputField,
  inputValue,
  messageFor,
  templateOf,
  templateProblem,
  withInput,
} from '../worker/channels/templates'
import type {
  ChannelTemplate,
  Field,
  TemplateInput,
  TemplateListProblem,
} from '../worker/channels/types'
import { api, unwrap } from './api'
import { FieldInputs, inputLook, readFields } from './fields'
import { Button, ErrorLine } from './ui'

/**
 * The message of a rule or a test: the kind's plain fields, or for a kind that
 * lists its provider's templates a picker with one input per value. It is
 * drawn from the template list alone and names no kind.
 */

export type Message = Record<string, unknown>

type ErrorFor = (name: string) => string | undefined

export type Templates = {
  templates: ChannelTemplate[]
  truncated: boolean
  manage_url: string | null
  /** Set when the list could not be read. */
  problem: TemplateListProblem | null
}

export function templatesQuery(productId: string, channelId: string) {
  return {
    queryKey: ['templates', productId, channelId] as const,
    queryFn: async (): Promise<Templates> =>
      (await unwrap(
        api.products[':id'].channels[':channelId'].templates.$get({
          param: { id: productId, channelId },
        }),
      )) as Templates,
    // A problem is asked again when the person comes back from fixing it.
    staleTime: (query: { state: { data?: Templates } }) =>
      query.state.data?.problem ? 0 : 60_000,
  }
}

/**
 * The message of a form that may hold plain inputs, a picker, or both. Values
 * only the picker writes stay, until the template is renamed by hand.
 */
export function readMessage(
  form: HTMLFormElement,
  fields: Field[],
  current: Message,
): Message {
  const shown = fields.filter(
    (field) =>
      !field.pickerOnly && form.elements.namedItem(`message.${field.key}`),
  )
  if (shown.length === 0) return current
  const typed = readFields(form, 'message', shown)
  const renamed = shown.some(
    (field) =>
      !field.templated && (current[field.key] ?? '') !== typed[field.key],
  )
  const kept = renamed
    ? {}
    : Object.fromEntries(
        fields
          .filter((field) => field.pickerOnly && field.key in current)
          .map((field) => [field.key, current[field.key]]),
      )
  return { ...kept, ...typed }
}

/** What is wrong before anything is sent, as an error for one input. `null` when it may be sent. */
export function messageProblem(
  list: Templates | undefined,
  fields: Field[],
  message: Message,
  /** `false` for a rule that is off: it may wait for a template's approval. */
  live: boolean,
): { name: string; message: string } | null {
  if (!list || list.problem) return null
  const template = templateOf(list.templates, message)
  const first = fields[0]?.key ?? ''
  if (!template) {
    if (message[first]) return null
    return { name: `message.${first}`, message: 'Choose a template.' }
  }
  const problem = templateProblem(
    live ? template : { ...template, problem: null },
    fields,
    message,
  )
  return (
    problem && { name: `message.${problem.field}`, message: problem.message }
  )
}

const tones = {
  good: 'bg-[#dcebdc] text-[#2f6b3a]',
  waiting: 'bg-[#f3e8c8] text-[#7a5a12]',
  bad: 'bg-[#f6dcd5] text-[#a8321f]',
}

export function TemplateStatus({
  status,
}: {
  status: ChannelTemplate['status']
}) {
  return (
    <span
      className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${tones[status.tone]}`}
    >
      {status.label}
    </span>
  )
}

/** What is wrong, what to do next, and the button that does it. */
export function Nudge({
  tone,
  title,
  next,
  detail,
  children,
}: {
  /** `info` when nothing is broken. */
  tone: 'info' | 'problem'
  title: string
  next?: string[]
  detail?: string | null
  children?: ReactNode
}) {
  return (
    <div
      role={tone === 'problem' ? 'alert' : 'status'}
      className={`space-y-2 rounded-md px-4 py-3 text-sm text-[#3f3830] ${tone === 'problem' ? 'bg-[#f6dcd5]/60' : 'bg-[#f3e8c8]'}`}
    >
      <p
        className={`font-medium ${tone === 'problem' ? 'text-[#a8321f]' : ''}`}
      >
        {title}
      </p>
      {next && next.length > 1 ? (
        <ol className="list-decimal space-y-1 pl-5">
          {next.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      ) : (
        next?.map((step) => <p key={step}>{step}</p>)
      )}
      {detail ? (
        <p className="text-xs break-words text-[#6d6458]">
          The provider said: {detail}
        </p>
      ) : null}
      {children ? (
        <div className="flex flex-wrap items-center gap-3 pt-1">{children}</div>
      ) : null}
    </div>
  )
}

export const nudgeLink =
  'rounded-md bg-[#1c1915] px-4 py-2 text-sm font-medium text-[#f3efe6] hover:bg-[#3f3830]'

/** Opens the channel's form (`Channels.tsx` reads `edit`). */
export function editChannelPath(productId: string, channelId: string): string {
  return `/products/${productId}/channels?edit=${encodeURIComponent(channelId)}`
}

/** The template list's problem. Opens the channel in a new tab, so a half-written rule stays. */
export function TemplateNudge({
  problem,
  productId,
  channelId,
  channelName,
  sameTab,
  loading,
  onRetry,
}: {
  problem: TemplateListProblem
  productId: string
  channelId: string
  channelName?: string
  sameTab?: boolean
  loading: boolean
  onRetry: () => void
}) {
  return (
    <Nudge
      tone={problem.setup ? 'info' : 'problem'}
      title={channelName ? `${channelName}: ${problem.title}` : problem.title}
      next={problem.next}
      detail={problem.detail}
    >
      {problem.action === 'edit_channel' ? (
        <Link
          to={editChannelPath(productId, channelId)}
          target={sameTab ? undefined : '_blank'}
          className={nudgeLink}
        >
          Edit the channel
        </Link>
      ) : null}
      <Button variant="quiet" disabled={loading} onClick={onRetry}>
        {loading ? 'Checking…' : 'Try again'}
      </Button>
    </Nudge>
  )
}

/** The account has no template, or none that may be sent: what to do at the provider. */
export function NoTemplatesNudge({ list }: { list: Templates }) {
  const none = list.templates.length === 0
  if (list.problem || list.templates.some((item) => item.problem === null)) {
    return null
  }
  return (
    <Nudge
      tone="info"
      title={
        none
          ? 'This account has no templates yet.'
          : "None of this account's templates can be sent now."
      }
      next={[
        none
          ? 'Create one at the provider and wait for its approval. Then refresh the list here.'
          : 'Each one says why. Correct one at the provider, or wait for its approval. Then refresh the list here.',
      ]}
    >
      {list.manage_url ? (
        <a
          href={list.manage_url}
          target="_blank"
          rel="noreferrer"
          className={nudgeLink}
        >
          {none ? 'Create a template' : 'Open templates at the provider'}
        </a>
      ) : null}
    </Nudge>
  )
}

const partLooks = {
  header: 'font-medium',
  body: '',
  footer: 'text-xs text-[#6d6458]',
  button: 'border-t border-[#ddd4c5] pt-2 text-center text-[#2b5c8a]',
}

/** The message as the person will see it. */
export function TemplatePreview({
  template,
  textFor,
}: {
  template: ChannelTemplate
  textFor?: (input: TemplateInput) => string
}) {
  return (
    <div className="max-w-sm space-y-2 rounded-lg border border-[#ddd4c5] bg-white px-4 py-3 text-sm">
      {template.parts.map((part, index) => (
        <p
          // biome-ignore lint/suspicious/noArrayIndexKey: a template's parts keep their order
          key={index}
          className={`break-words whitespace-pre-wrap ${partLooks[part.role]}`}
        >
          {filledPart(template, index, textFor ?? (() => ''))}
        </p>
      ))}
    </div>
  )
}

function InputRow({
  input,
  message,
  error,
  onChange,
}: {
  input: TemplateInput
  message: Message
  error: string | undefined
  onChange: (value: string) => void
}) {
  const id = `field-message.${inputField(input)}`
  const help = [input.help, input.example ? `Example: ${input.example}` : '']
    .filter(Boolean)
    .join(' ')
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-[#3f3830]">
        {input.label}
        {input.required ? null : (
          <span className="font-normal text-[#6d6458]"> (optional)</span>
        )}
      </label>
      <input
        id={id}
        type="text"
        value={inputValue(message, input)}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        className={inputLook}
      />
      {help ? (
        <p className="mt-1 text-xs break-words text-[#6d6458]">{help}</p>
      ) : null}
      <ErrorLine message={error} />
    </div>
  )
}

function Picker({
  list,
  fields,
  message,
  errorFor,
  loading,
  onRefresh,
  onChange,
}: {
  list: Templates
  fields: Field[]
  message: Message
  errorFor: ErrorFor
  loading: boolean
  onRefresh: () => void
  onChange: (next: (current: Message) => Message) => void
}) {
  const template = templateOf(list.templates, message)
  const named = message[fields[0]?.key ?? '']
  const shown = new Set(template?.inputs.map(inputField))
  const error = fields
    .filter((field) => !shown.has(field.key))
    .map((field) => errorFor(`message.${field.key}`))
    .find(Boolean)
  const usable = list.templates.filter((item) => item.problem === null)
  const blocked = list.templates.filter((item) => item.problem !== null)
  const optionText = (item: ChannelTemplate) =>
    item.language ? `${item.name} (${item.language})` : item.name
  return (
    <>
      <div>
        <label
          htmlFor="field-template"
          className="block text-sm font-medium text-[#3f3830]"
        >
          Template
        </label>
        <select
          id="field-template"
          value={template?.id ?? ''}
          onChange={(event) => {
            const next = list.templates.find(
              (item) => item.id === event.target.value,
            )
            if (next) onChange(() => messageFor(next))
          }}
          aria-invalid={error ? true : undefined}
          className={inputLook}
        >
          {template ? null : <option value="">Choose a template</option>}
          {usable.map((item) => (
            <option key={item.id} value={item.id}>
              {optionText(item)}
            </option>
          ))}
          {blocked.length > 0 ? (
            <optgroup label="Cannot be used now">
              {blocked.map((item) => (
                <option key={item.id} value={item.id} disabled>
                  {optionText(item)}:{' '}
                  {item.status.tone === 'good'
                    ? 'not supported yet'
                    : item.status.label.toLowerCase()}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        {!template && typeof named === 'string' && named ? (
          <p className="mt-1 text-sm text-[#a8321f]">
            "{named}" is not on this channel's account in this language. Choose
            another template, or create it at the provider and refresh.
          </p>
        ) : null}
        {template?.problem && !error ? (
          <p className="mt-1 text-sm text-[#a8321f]">{template.problem}</p>
        ) : null}
        <ErrorLine message={error} />
        <div className="mt-2 flex flex-wrap items-center gap-4 text-sm text-[#6d6458]">
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="underline underline-offset-2 disabled:opacity-50"
          >
            {loading ? 'Refreshing…' : 'Refresh the list'}
          </button>
          {list.manage_url ? (
            <a
              href={list.manage_url}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              Create or edit templates at the provider
            </a>
          ) : null}
        </div>
      </div>
      <NoTemplatesNudge list={list} />
      {template?.inputs.map((input) => (
        <InputRow
          key={`${template.id}.${inputField(input)}`}
          input={input}
          message={message}
          error={errorFor(`message.${inputField(input)}`)}
          onChange={(value) =>
            onChange((current) => withInput(current, input, value))
          }
        />
      ))}
    </>
  )
}

export function MessageEditor({
  productId,
  channelId,
  fields,
  hasTemplates,
  message,
  startMessage,
  errorFor,
  onChange,
}: {
  productId: string
  channelId: string
  fields: Field[]
  hasTemplates: boolean
  message: Message
  startMessage?: Message
  errorFor: ErrorFor
  onChange: (next: (current: Message) => Message) => void
}) {
  const [byHand, setByHand] = useState(false)
  const list = useQuery({
    ...templatesQuery(productId, channelId),
    enabled: hasTemplates,
  })
  const plain = (
    <FieldInputs
      group="message"
      fields={fields}
      values={byHand ? message : startMessage}
      errorFor={errorFor}
    />
  )
  if (!hasTemplates) return plain
  if (list.isPending) {
    return <p className="text-sm text-[#6d6458]">Loading templates…</p>
  }
  if (list.data && !list.data.problem && !byHand) {
    return (
      <>
        <Picker
          list={list.data}
          fields={fields}
          message={message}
          errorFor={errorFor}
          loading={list.isFetching}
          onRefresh={() => list.refetch()}
          onChange={onChange}
        />
        {list.data.truncated ? (
          <div className="space-y-2 text-sm text-[#6d6458]">
            <p>
              This account has more templates than Catalyst lists. If yours is
              not here, type its name.
            </p>
            <Button variant="quiet" onClick={() => setByHand(true)}>
              Type the name
            </Button>
          </div>
        ) : null}
      </>
    )
  }
  const problem = list.data?.problem
  return (
    <>
      {problem ? (
        <TemplateNudge
          problem={problem}
          productId={productId}
          channelId={channelId}
          loading={list.isFetching}
          onRetry={() => list.refetch()}
        />
      ) : list.error ? (
        <Nudge
          tone="problem"
          title="The templates did not load."
          next={[list.error.message]}
        >
          <Button
            variant="quiet"
            disabled={list.isFetching}
            onClick={() => list.refetch()}
          >
            Try again
          </Button>
        </Nudge>
      ) : null}
      {byHand ? null : (
        <p className="text-sm text-[#6d6458]">
          Until then you can type an approved template's name yourself. Catalyst
          cannot check it before it sends.
        </p>
      )}
      {plain}
    </>
  )
}
