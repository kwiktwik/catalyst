import type { ReactNode } from 'react'
import { Button } from './button'

export const cardLook = 'rounded-lg border border-line bg-card'

/** The title of a screen, one line about it, and what a person can do there. */
export function PageHeader({
  title,
  mono,
  children,
  actions,
}: {
  title: string
  /** The title is an id. */
  mono?: boolean
  children?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        <h1
          className={`text-title font-semibold [overflow-wrap:anywhere] ${mono ? 'font-mono' : ''}`}
        >
          {title}
        </h1>
        {children ? (
          <p className="mt-1 max-w-3xl text-muted">{children}</p>
        ) : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  )
}

export type Tone = 'good' | 'warn' | 'bad' | 'idle'

const toneLooks: Record<Tone, string> = {
  good: 'bg-good-soft text-good',
  warn: 'bg-warn-soft text-warn',
  bad: 'bg-bad-soft text-bad',
  idle: 'bg-idle-soft text-idle',
}

export function StatusBadge({
  tone,
  children,
}: {
  tone: Tone
  children: ReactNode
}) {
  return (
    <span
      className={`inline-block shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${toneLooks[tone]}`}
    >
      {children}
    </span>
  )
}

/** A sentence or two about something that needs attention, with what to do beside it. */
export function Callout({
  tone,
  children,
  action,
  role,
}: {
  tone: Tone
  children: ReactNode
  action?: ReactNode
  role?: 'alert' | 'status'
}) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 rounded-md px-4 py-3 ${toneLooks[tone]}`}
    >
      <div role={role} className="min-w-0 flex-1 basis-60">
        {children}
      </div>
      {action}
    </div>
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
  action?: ReactNode
}) {
  return (
    <div className={`${cardLook} px-4 py-10 text-center sm:px-8`}>
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="mx-auto mt-1 max-w-xl text-muted">{children}</p>
      {action ? <div className="mt-6">{action}</div> : null}
    </div>
  )
}

/** A list that could not be read. */
export function ErrorState({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  return (
    <Callout
      tone="bad"
      role="alert"
      action={
        <Button variant="quiet" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {message}
    </Callout>
  )
}

/** A list whose filters leave nothing. */
export function NoMatches({
  children,
  onClear,
}: {
  children: ReactNode
  onClear: () => void
}) {
  return (
    <div className={`${cardLook} px-4 py-10 text-center`}>
      <p className="text-muted">{children}</p>
      <div className="mt-4">
        <Button variant="quiet" onClick={onClear}>
          Clear filters
        </Button>
      </div>
    </div>
  )
}

/** A list that is loading. */
export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <div className={`${cardLook} divide-y divide-line`}>
      <p className="sr-only">Loading…</p>
      {Array.from({ length: rows }, (_, row) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows are all the same
        <div key={row} aria-hidden="true" className="flex gap-4 px-4 py-4">
          <div className="h-3 w-1/4 animate-pulse rounded bg-subtle" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-subtle" />
        </div>
      ))}
    </div>
  )
}
