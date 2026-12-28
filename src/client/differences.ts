import type { Field } from '../worker/channels/types'

/** One line of what an edit changes, on the approval page. */
export type Difference = { label: string; before: string; after: string }

export function valueText(value: unknown): string {
  if (Array.isArray(value)) return value.map(valueText).join('\n')
  if (value === undefined || value === null || value === '') return 'Empty'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export function labelOf(
  fields: readonly Field[] | undefined,
  key: string,
): string {
  return fields?.find((field) => field.key === key)?.label ?? key
}

/** The kind of a message (docs/UNSUBSCRIBE.md). */
export const kindWords = (transactional: boolean | undefined): string =>
  transactional ? 'Transactional' : 'Marketing'
