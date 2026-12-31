import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { templateOf } from '../../worker/channels/templates'
import type { DraftStep } from '../../worker/flows/definition'
import { isSame } from '../../worker/flows/same'
import {
  type Message,
  MessageEditor,
  readMessage,
  templatesQuery,
} from '../message-editor'
import { MessageKindInput } from '../message-kind'
import { takesMessageOf } from '../message-move'
import { useTransactionalOn } from '../pages/Product'
import { RetryHoursInput } from '../retry-hours'
import type { Channel, Kind } from '../rules/model'
import { ChannelNote } from '../rules/notes'
import {
  Preview,
  type PreviewData,
  usePreview,
  VariableList,
} from '../rules/preview'
import { SendHoursInput } from '../send-hours'
import { ErrorLine, inputLook, labelLook } from '../ui'
import type { FieldError } from './panels'

type MessageStep = DraftStep & { type: 'message' }

/** The channel and the message, with the editor, the template picker and the preview of a rule. */
export function MessagePanel({
  productId,
  eventName,
  step,
  channels,
  kinds,
  onChange,
  fieldError,
}: {
  productId: string
  /** The flow's trigger: the preview is filled in with the latest one. */
  eventName: string
  step: MessageStep
  channels: Channel[]
  kinds: Kind[]
  onChange: (step: DraftStep) => void
  fieldError: FieldError
}) {
  const form = useRef<HTMLFormElement>(null)
  const transactionalOn = useTransactionalOn()
  // The step as it was when this opened: going back to its channel brings its message back.
  const [opened] = useState(step)
  // What the inputs of a channel start with.
  const [start, setStart] = useState({
    channelId: step.channel_id ?? '',
    message: step.message as Message,
  })
  // Text that is no list of numbers is not in the step: it says so here.
  const [badHours, setBadHours] = useState(false)
  const channelId = step.channel_id ?? ''
  const message: Message = step.message
  const channel = channels.find((one) => one.id === channelId)
  const kind = kinds.find((one) => one.kind === channel?.kind)
  const templates = useQuery({
    ...templatesQuery(productId, channelId),
    enabled: channel !== undefined && kind?.templates === true,
  })
  const template = templates.data
    ? templateOf(templates.data.templates, message)
    : null
  const preview = usePreview(productId, eventName, channel?.id ?? '', message)
  const loaded = preview.data as PreviewData | undefined
  const data = loaded && {
    ...loaded,
    // A field only the picker fills is noise here while it is empty.
    fields:
      loaded.fields?.filter(
        (field) =>
          field.value?.length ||
          !kind?.messageFields.find((one) => one.key === field.key)?.pickerOnly,
      ) ?? null,
  }

  const setMessage = (next: Message) =>
    onChange({ ...step, message: next as MessageStep['message'] })

  // A select shows its first choice before anyone chose it. What is on the
  // screen is what is saved, so it is read once the inputs are there.
  const read = useRef(() => {})
  useEffect(() => {
    read.current = () => {
      if (!form.current || !kind) return
      const shown = readMessage(form.current, kind.messageFields, message)
      if (!isSame(shown, message)) setMessage(shown)
    }
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: another channel has other inputs
  useEffect(() => {
    read.current()
  }, [channelId])

  return (
    <form
      ref={form}
      noValidate
      className="space-y-5"
      onSubmit={(event) => event.preventDefault()}
      onChange={(event) => {
        // The channel, the retries, the hours and the kind are not part of the message.
        const { id } = event.target as Element
        if (/^field-(channel_id|retry_hours|send_hours|transactional)/.test(id))
          return
        if (!kind) return
        const shown = readMessage(
          event.currentTarget,
          kind.messageFields,
          message,
        )
        if (!isSame(shown, message)) setMessage(shown)
      }}
    >
      <div>
        <label htmlFor="field-channel_id" className={labelLook}>
          Channel
        </label>
        <select
          id="field-channel_id"
          value={channel ? channelId : ''}
          onChange={(event) => {
            const next = event.target.value
            const { retry_hours, ...rest } = step
            const nextKind = kinds.find(
              (one) =>
                one.kind === channels.find((item) => item.id === next)?.kind,
            )
            const says = nextKind?.saysNotNow
            const nextMessage = takesMessageOf(kind, nextKind)
              ? step.message
              : opened.channel_id === next
                ? opened.message
                : {}
            setStart({ channelId: next, message: nextMessage })
            onChange({
              ...rest,
              // Kept for a channel that has the input for it.
              ...(says && retry_hours ? { retry_hours } : {}),
              channel_id: next || null,
              message: nextMessage,
            })
          }}
          aria-invalid={fieldError('channel_id') ? true : undefined}
          className={inputLook}
        >
          {channel ? null : <option value="">Choose a channel</option>}
          {channels.map((one) => (
            <option key={one.id} value={one.id}>
              {one.name} ({one.kind_label})
            </option>
          ))}
        </select>
        <ChannelNote
          productId={productId}
          removed={false}
          none={channels.length === 0}
          broken={channel?.status === 'error'}
        />
        {kind?.recipientTrait ? (
          <p className="mt-1 text-xs text-muted">
            Sends to each person's{' '}
            <code className="font-mono">{kind.recipientTrait}</code> trait.
            Someone without one is skipped and goes on to the next step.
          </p>
        ) : null}
        <ErrorLine message={fieldError('channel_id')} />
      </div>
      {channel && kind ? (
        <>
          <MessageEditor
            key={channelId}
            productId={productId}
            channelId={channelId}
            fields={kind.messageFields}
            hasTemplates={kind.templates === true}
            message={message}
            startMessage={
              start.channelId === channelId ? start.message : undefined
            }
            errorFor={fieldError}
            onChange={(next) => setMessage(next(message))}
          />
          {kind.saysNotNow ? (
            <RetryHoursInput
              hours={step.retry_hours ?? []}
              onChange={(hours) => {
                setBadHours(typeof hours === 'string')
                const { retry_hours: _, ...rest } = step
                onChange(
                  typeof hours === 'string' || hours.length === 0
                    ? rest
                    : { ...rest, retry_hours: hours },
                )
              }}
              error={
                badHours
                  ? 'Enter the hours as numbers, like 3, 6, 12.'
                  : fieldError('retry_hours')
              }
            />
          ) : null}
          <SendHoursInput
            hours={step.send_hours}
            onChange={(hours) => {
              const { send_hours: _, ...rest } = step
              onChange(hours ? { ...rest, send_hours: hours } : rest)
            }}
            error={fieldError('send_hours')}
          />
          {transactionalOn || step.transactional ? (
            <MessageKindInput
              transactional={step.transactional === true}
              onChange={(transactional) => {
                const { transactional: _, ...rest } = step
                onChange(transactional ? { ...rest, transactional } : rest)
              }}
              error={fieldError('transactional')}
            />
          ) : null}
          <section className="rounded-lg border border-dashed border-line-strong px-4 py-3">
            <h3 className="mb-2 font-semibold">Preview</h3>
            {eventName === '' && !template ? (
              <p className="text-muted">
                Choose the event that starts the flow to see a preview.
              </p>
            ) : preview.isError ? (
              <ErrorLine message={preview.error.message} />
            ) : (
              <Preview
                data={eventName === '' ? undefined : data}
                template={template}
                message={message}
              />
            )}
          </section>
          <VariableList
            properties={Object.keys(data?.event?.properties ?? {})}
            traits={Object.keys(data?.user?.traits ?? {})}
          />
        </>
      ) : null}
    </form>
  )
}
