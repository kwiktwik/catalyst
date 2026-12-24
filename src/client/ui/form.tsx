import { ApiError, errorField } from '../api'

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
    <p role="alert" className="mt-1.5 text-sm text-bad">
      {message}
    </p>
  )
}

/** An input, select or text area; the caller sets its width. */
export const inputBase =
  'rounded-md border border-line-strong bg-card px-3 py-1.5 text-sm text-ink aria-invalid:border-bad'

export const inputLook = `mt-1 w-full ${inputBase}`

export const labelLook = 'block text-sm font-medium'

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
      <label htmlFor={id} className={labelLook}>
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
        className={inputLook}
      />
      <div id={`${id}-error`}>
        <ErrorLine message={error} />
      </div>
    </div>
  )
}

export function formValue(form: HTMLFormElement, name: string): string {
  const value = new FormData(form).get(name)
  return typeof value === 'string' ? value : ''
}
