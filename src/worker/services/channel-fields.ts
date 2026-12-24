import type { Field } from '../channels'
import { limits } from '../limits'
import type { Config } from './channels'
import { invalid } from './refusal'

function isEmpty(value: unknown): boolean {
  return (
    value == null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

/** A `list` field's values, trimmed. A templated one is read by position, so a blank inside it stays. */
function checkList(field: Field, raw: unknown, refuse: Refuse): string[] {
  const items = Array.isArray(raw) ? raw : null
  if (!items?.every((item) => typeof item === 'string')) {
    throw refuse(`${field.label} must be a list of text values.`)
  }
  const trimmed = items.map((item) => item.trim())
  const list = field.templated ? trimmed : trimmed.filter(Boolean)
  while (list.at(-1) === '') list.pop()
  if (list.length > limits.channelListItems) {
    throw refuse(
      `${field.label} takes at most ${limits.channelListItems} values.`,
    )
  }
  if (list.some((item) => item.length > limits.channelFieldChars)) {
    throw refuse(
      `Each value of ${field.label} must be at most ${limits.channelFieldChars} characters.`,
    )
  }
  if (field.required && list.length === 0) {
    throw refuse(`Enter ${field.label}.`)
  }
  return list
}

type Refuse = (message: string) => Error

/**
 * Checks values against an adapter's declared fields and keeps only those
 * keys; a wrong one is refused as `invalid_<group>.<key>`. With `stored`, an
 * empty `secret` field keeps the stored value.
 */
export function checkFields(
  group: 'config' | 'message',
  fields: Field[],
  input: Config,
  stored: Config | null,
): Config {
  const values: Config = {}
  for (const field of fields) {
    const refuse = (message: string) =>
      invalid(`${group}.${field.key}`, message)
    const raw = input[field.key]
    if (isEmpty(raw)) {
      const kept = stored?.[field.key]
      if (field.type === 'secret' && typeof kept === 'string' && kept) {
        values[field.key] = kept
        continue
      }
      if (field.required) throw refuse(`Enter ${field.label}.`)
      continue
    }
    if (field.type === 'list') {
      values[field.key] = checkList(field, raw, refuse)
      continue
    }
    if (typeof raw !== 'string') throw refuse(`${field.label} must be text.`)
    // A secret is kept exactly as typed; other text is trimmed.
    const value = field.type === 'secret' ? raw : raw.trim()
    if (value.length > limits.channelFieldChars) {
      throw refuse(
        `${field.label} must be at most ${limits.channelFieldChars} characters.`,
      )
    }
    if (
      field.type === 'select' &&
      !field.options?.some((option) => option.value === value)
    ) {
      throw refuse(`Choose one of the options for ${field.label}.`)
    }
    values[field.key] = value
  }
  return values
}
