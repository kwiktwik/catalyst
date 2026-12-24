import type { ReactNode } from 'react'
import { Link } from 'react-router'

/** `primary` is filled: at most one is on a screen. */
export type ButtonVariant = 'primary' | 'quiet'

export function buttonLook(variant: ButtonVariant): string {
  const look =
    variant === 'primary'
      ? 'border-accent bg-accent text-on-accent hover:border-accent-strong hover:bg-accent-strong'
      : 'border-line-strong bg-card text-ink hover:bg-subtle'
  return `inline-flex items-center justify-center rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${look}`
}

export const linkLook =
  'text-accent underline underline-offset-2 hover:text-accent-strong'

export function Button({
  children,
  type = 'button',
  variant = 'primary',
  disabled,
  onClick,
}: {
  children: ReactNode
  type?: 'button' | 'submit'
  variant?: ButtonVariant
  disabled?: boolean
  onClick?: () => void
}) {
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className={buttonLook(variant)}
    >
      {children}
    </button>
  )
}

/** A link that looks like a button. */
export function ButtonLink({
  to,
  children,
  variant = 'quiet',
  newTab,
}: {
  to: string
  children: ReactNode
  variant?: ButtonVariant
  newTab?: boolean
}) {
  return (
    <Link
      to={to}
      target={newTab ? '_blank' : undefined}
      className={buttonLook(variant)}
    >
      {children}
    </Link>
  )
}
