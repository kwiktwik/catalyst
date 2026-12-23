import type { ReactNode } from 'react'
import type { Field } from '../worker/channels/types'
import { ErrorLine } from './ui'

/**
 * The one form drawn from a channel kind's declared fields (`configFields` or
 * `messageFields`). It knows the five field types and no kind.
 */

export const inputLook =
  'mt-1 w-full rounded-md border border-[#cfc6b8] bg-white px-3 py-2 text-[#1c1915] outline-none focus:border-[#1c1915]'

function textOf(value: unknown): string {
  if (Array.isArray(value)) return value.join('\n')
  return typeof value === 'string' ? value : ''
}

function FieldInput({
  field,
  name,
  defaultValue,
  last4,
  error,
}: {
  field: Field
  name: string
  defaultValue: unknown
  last4: string | undefined
  error: string | undefined
}) {
  const id = `field-${name}`
  const described = error
    ? `${id}-error`
    : field.help
      ? `${id}-help`
      : undefined
  const common = {
    id,
    name,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': described,
    className: inputLook,
  }
  let input: ReactNode
  switch (field.type) {
    case 'secret':
      input = (
        <input
          {...common}
          type="password"
          autoComplete="off"
          placeholder={
            last4 ? `…${last4}  (leave empty to keep it)` : undefined
          }
        />
      )
      break
    case 'textarea':
      input = (
        <textarea {...common} rows={4} defaultValue={textOf(defaultValue)} />
      )
      break
    case 'list':
      input = (
        <textarea
          {...common}
          rows={3}
          placeholder="One per line"
          defaultValue={textOf(defaultValue)}
        />
      )
      break
    case 'select':
      input = (
        <select {...common} defaultValue={textOf(defaultValue)}>
          {field.required ? null : <option value="">None</option>}
          {field.options?.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )
      break
    default:
      input = (
        <input {...common} type="text" defaultValue={textOf(defaultValue)} />
      )
  }
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-[#3f3830]">
        {field.label}
        {field.required ? null : (
          <span className="font-normal text-[#6d6458]"> (optional)</span>
        )}
      </label>
      {input}
      {field.help ? (
        <p id={`${id}-help`} className="mt-1 text-xs text-[#6d6458]">
          {field.help}
        </p>
      ) : null}
      <div id={`${id}-error`}>
        <ErrorLine message={error} />
      </div>
    </div>
  )
}

/** The inputs of one group of fields. Each input is named `<group>.<key>`, the field an error code `invalid_<group>.<key>` points to. */
export function FieldInputs({
  group,
  fields,
  values,
  last4,
  errorFor,
}: {
  group: string
  fields: Field[]
  values?: Record<string, unknown>
  last4?: Record<string, string>
  errorFor: (name: string) => string | undefined
}) {
  return (
    <>
      {fields.map((field) => {
        if (field.pickerOnly) return null
        const name = `${group}.${field.key}`
        return (
          <FieldInput
            key={name}
            field={field}
            name={name}
            defaultValue={values?.[field.key]}
            last4={last4?.[field.key]}
            error={errorFor(name)}
          />
        )
      })}
    </>
  )
}

/** Reads the values of `FieldInputs` back out of a form. A `list` becomes its non-empty lines. */
export function readFields(
  form: HTMLFormElement,
  group: string,
  fields: Field[],
): Record<string, unknown> {
  const data = new FormData(form)
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const raw = data.get(`${group}.${field.key}`)
    const value = typeof raw === 'string' ? raw : ''
    out[field.key] =
      field.type === 'list'
        ? value
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
        : value
  }
  return out
}
