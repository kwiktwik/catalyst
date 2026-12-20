import type { FormEvent, ReactNode } from 'react'
import { Button, ErrorLine, errorFor, Field } from '../ui'

/** The shared Log in / Sign up form: email, password, one button. */
export function AuthForm({
  title,
  intro,
  submitLabel,
  passwordAutoComplete,
  pending,
  error,
  onSubmit,
  footer,
}: {
  title: string
  intro?: ReactNode
  submitLabel: string
  passwordAutoComplete: string
  pending: boolean
  error: unknown
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  footer: ReactNode
}) {
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-6">
      <p className="text-xs tracking-[0.22em] text-[#6d6458] uppercase">
        Catalyst
      </p>
      <h1 className="mt-3 font-serif text-4xl font-normal">{title}</h1>
      {intro ? <div className="mt-3 text-[#3f3830]">{intro}</div> : null}
      <form noValidate onSubmit={onSubmit} className="mt-8 space-y-5">
        <Field
          label="Email"
          name="email"
          type="email"
          autoComplete="email"
          error={errorFor(error, 'email')}
        />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete={passwordAutoComplete}
          error={errorFor(error, 'password')}
        />
        <div>
          <Button type="submit" disabled={pending}>
            {submitLabel}
          </Button>
          <ErrorLine message={errorFor(error, null)} />
        </div>
      </form>
      <p className="mt-8 text-sm text-[#3f3830]">{footer}</p>
    </main>
  )
}
