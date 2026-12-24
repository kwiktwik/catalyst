import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { inputValue } from '../../worker/channels/templates'
import type { ChannelTemplate } from '../../worker/channels/types'
import { api, unwrap } from '../api'
import { TemplatePreview } from '../message-editor'
import { copyToClipboard, ErrorLine } from '../ui'

/** What is beside the rule editor: the message as it will read, and the tags it may use. */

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
      className="flex w-full items-center justify-between gap-2 rounded border border-line bg-page px-2 py-1 text-left font-mono text-xs text-ink hover:border-accent hover:bg-card"
    >
      <span className="truncate">{tag}</span>
      {copied ? (
        <span className="shrink-0 font-sans text-xs font-medium text-good">
          Copied
        </span>
      ) : note ? (
        <span className="shrink-0 font-sans text-xs text-muted">{note}</span>
      ) : null}
    </button>
  )
}

/** The variables a person may put in a templated field, with the keys of the latest event and its user. */
export function VariableList({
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
    <aside className="rounded-md border border-line bg-card px-4 py-3 text-sm">
      <h2 className="font-semibold">Variables</h2>
      <p className="mt-1 text-xs text-muted">
        Click to copy a tag into a message field. Add a fallback like{' '}
        <code className="font-mono">
          {'{{ user.traits.first_name | default: "there" }}'}
        </code>
        ; without one, a user missing that value is skipped.
      </p>
      <div className="mt-3 space-y-3">
        {groups.map((group) => (
          <div key={group.label}>
            <p className="mb-1 text-xs font-medium text-muted">{group.label}</p>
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
        <p className="mt-3 text-xs text-muted">
          Any key works after{' '}
          <code className="font-mono">event.properties.</code> and{' '}
          <code className="font-mono">user.traits.</code>. Once an event
          arrives, its keys appear here.
        </p>
      ) : null}
    </aside>
  )
}

export type PreviewData = {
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

export function Preview({
  data,
  template,
  message,
  tested,
  named,
}: {
  data: PreviewData | undefined
  /** The chosen template, drawn as the person will see it. */
  template: ChannelTemplate | null
  message: Record<string, unknown>
  /** The Test screen names the event, and says itself what is missing. */
  tested?: boolean
  /** The page says once which event this is filled in from. */
  named?: boolean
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
        {tested || named ? null : data?.event ? (
          <p className="text-xs text-muted">
            Filled in from the latest event of this name, from user{' '}
            <span className="font-mono">{data.event.user_id}</span>.
          </p>
        ) : (
          <p className="text-xs text-muted">
            Values are filled in once an event of this name has arrived.
          </p>
        )}
        <ErrorLine message={error ?? undefined} />
        {missing.length > 0 && !tested ? (
          <p className="text-sm text-bad">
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
      <p className="text-sm text-muted">
        No event of this name has arrived yet. The preview appears once one
        does.
      </p>
    )
  }
  return (
    <div className="space-y-3">
      {tested || named ? null : (
        <p className="text-xs text-muted">
          Rendered with the latest event of this name, from user{' '}
          <span className="font-mono">{data.event.user_id}</span>.
        </p>
      )}
      {data.fields.map((field) => (
        <div key={field.key}>
          <p className="text-xs font-medium text-ink">{field.label}</p>
          {field.error ? (
            <p className="text-sm text-bad">{field.error}</p>
          ) : (
            <pre className="mt-1 rounded-md border border-line bg-page px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
              {Array.isArray(field.value)
                ? field.value.join('\n')
                : field.value || ' '}
            </pre>
          )}
          {field.missing.length > 0 && !tested ? (
            <p className="mt-1 text-sm text-bad">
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

/** The message rendered by the server with the latest event of that name, once the typing pauses. */
export function usePreview(
  productId: string,
  eventName: string,
  channelId: string,
  message: Record<string, unknown>,
) {
  const draft = useSettled(
    JSON.stringify({ eventName: eventName.trim(), channelId, message }),
    400,
  )
  return useQuery({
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
}
