import { type ReactNode, useEffect, useState } from 'react'
import { ApiError, errorField } from './api'

export function errorFor(
  error: unknown,
  field: string | null,
): string | undefined {
  if (error == null) return undefined
  if (!(error instanceof ApiError)) {
    return field == null
      ? 'Something went wrong. Try again in a moment.'
      : undefined
  }
  return errorField(error) === field ? error.message : undefined
}

export function ErrorLine({ message }: { message: string | undefined }) {
  if (!message) return null
  return (
    <p role="alert" className="mt-1.5 text-sm text-[#a8321f]">
      {message}
    </p>
  )
}

export function Field({
  label,
  name,
  type = 'text',
  autoComplete,
  defaultValue,
  error,
}: {
  label: string
  name: string
  type?: string
  autoComplete?: string
  defaultValue?: string
  error: string | undefined
}) {
  const id = `field-${name}`
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-[#3f3830]">
        {label}
      </label>
      <input
        id={id}
        name={name}
        type={type}
        autoComplete={autoComplete}
        defaultValue={defaultValue}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className="mt-1 w-full rounded-md border border-[#cfc6b8] bg-white px-3 py-2 text-[#1c1915] outline-none focus:border-[#1c1915]"
      />
      <div id={`${id}-error`}>
        <ErrorLine message={error} />
      </div>
    </div>
  )
}

export function Button({
  children,
  type = 'button',
  variant = 'primary',
  disabled,
  onClick,
}: {
  children: ReactNode
  type?: 'button' | 'submit'
  variant?: 'primary' | 'quiet'
  disabled?: boolean
  onClick?: () => void
}) {
  const look =
    variant === 'primary'
      ? 'bg-[#1c1915] text-[#f3efe6] hover:bg-[#3f3830]'
      : 'border border-[#cfc6b8] bg-transparent text-[#1c1915] hover:bg-[#e8e1d4]'
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-md px-4 py-2 text-sm font-medium disabled:opacity-50 ${look}`}
    >
      {children}
    </button>
  )
}

/** What an empty screen shows: what the thing is, and one button to create it. */
export function EmptyState({
  title,
  children,
  action,
}: {
  title: string
  children: ReactNode
  action: ReactNode
}) {
  return (
    <div className="rounded-xl border border-dashed border-[#cfc6b8] bg-white/40 px-6 py-10 text-center lg:px-10 lg:py-12">
      <h2 className="font-serif text-2xl">{title}</h2>
      <p className="mx-auto mt-2 max-w-xl text-[#3f3830]">{children}</p>
      <div className="mt-6">{action}</div>
    </div>
  )
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

export function formValue(form: HTMLFormElement, name: string): string {
  const value = new FormData(form).get(name)
  return typeof value === 'string' ? value : ''
}

/** Copies text to clipboard when allowed; returns whether it succeeded. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function CopyButton({
  text,
  label,
  copiedLabel = 'Copied',
  variant = 'primary',
}: {
  text: string
  label: string
  copiedLabel?: string
  variant?: 'primary' | 'quiet'
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Button
      variant={variant}
      onClick={async () => {
        if (await copyToClipboard(text)) setCopied(true)
      }}
    >
      {copied ? copiedLabel : label}
    </Button>
  )
}

/** Stands in for Copy for agent while a channel's kind is unknown, so no prompt is built without it. */
export function MissingKindNote({ loading }: { loading: boolean }) {
  return (
    <span className="self-center text-sm text-[#6d6458]">
      {loading
        ? 'Loading channel kinds…'
        : "Copy for agent needs this channel's kind, which did not load. Reload the page."}
    </span>
  )
}

/** Picks a short, readable default name for a key created from the one-click agent setup flow. */
export function nextAgentKeyName(existing: { name: string }[]): string {
  const used = new Set(existing.map((key) => key.name))
  if (!used.has('Agent setup')) return 'Agent setup'
  for (let i = 2; i < 100; i++) {
    const candidate = `Agent setup ${i}`
    if (!used.has(candidate)) return candidate
  }
  return 'Agent setup'
}
