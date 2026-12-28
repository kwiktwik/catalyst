import type { Field } from '../channels'
import {
  type Part,
  parse,
  preview,
  render,
  type TemplateValues,
} from '../template'

/**
 * A rule's message against its kind's `messageFields`: templated fields
 * (`templated: 'text' | 'html'`) are rendered, the rest pass as stored. A
 * `list` field renders each value.
 */

type Message = Record<string, unknown>

/** The first template in the message that does not parse, as `{ key, message }`, or `null`. */
export function messageTemplateProblem(
  fields: Field[],
  message: Message,
): { key: string; message: string } | null {
  for (const field of fields) {
    if (!field.templated) continue
    for (const text of textsOf(message[field.key])) {
      const parsed = parse(text)
      if (!parsed.ok) {
        return { key: field.key, message: `${field.label}: ${parsed.message}` }
      }
    }
  }
  return null
}

/** The first field of a transactional message that uses the unsubscribe link, which it does not have, or `null`. */
export function unsubscribeLinkProblem(
  fields: Field[],
  message: Message,
): { key: string; message: string } | null {
  for (const field of fields) {
    if (!field.templated) continue
    const uses = textsOf(message[field.key]).some((text) => {
      const parsed = parse(text)
      return (
        parsed.ok &&
        parsed.parts.some(
          (part) => part.type === 'var' && part.path === 'unsubscribe_url',
        )
      )
    })
    if (!uses) continue
    return {
      key: field.key,
      message: `${field.label}: a transactional message has no unsubscribe link. Take {{ unsubscribe_url }} out, or make this a marketing message.`,
    }
  }
  return null
}

function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  return []
}

function partsOf(text: string): Part[] {
  const parsed = parse(text)
  if (!parsed.ok) throw new Error(parsed.message)
  return parsed.parts
}

export type RenderedMessage =
  { ok: true; message: Message } | { ok: false; missing: string }

/** Every field rendered, or the path of the first variable with no value and no default. Throws on a template that does not parse. */
export function renderMessage(
  fields: Field[],
  message: Message,
  values: TemplateValues,
): RenderedMessage {
  const out: Message = {}
  for (const field of fields) {
    const raw = message[field.key]
    if (raw === undefined) continue
    const mode = field.templated
    if (!mode) {
      out[field.key] = raw
      continue
    }
    const one = (text: string): string | { missing: string } => {
      const result = render(partsOf(text), values, mode)
      return result.ok ? result.text : { missing: result.missing }
    }
    if (Array.isArray(raw)) {
      const list: string[] = []
      for (const item of textsOf(raw)) {
        const text = one(item)
        if (typeof text !== 'string')
          return { ok: false, missing: text.missing }
        list.push(text)
      }
      out[field.key] = list
      continue
    }
    if (typeof raw !== 'string') {
      out[field.key] = raw
      continue
    }
    const text = one(raw)
    if (typeof text !== 'string') return { ok: false, missing: text.missing }
    out[field.key] = text
  }
  return { ok: true, message: out }
}

export type PreviewField = {
  key: string
  label: string
  /** The rendered value; a missing variable stays as its tag. `null` when the template does not parse. */
  value: string | string[] | null
  missing: string[]
  error: string | null
}

/** For the rule editor: each field rendered, with every variable that has no value. */
export function previewMessage(
  fields: Field[],
  message: Message,
  values: TemplateValues,
): PreviewField[] {
  return fields.map((field) => {
    const raw = message[field.key]
    const base = { key: field.key, label: field.label }
    const mode = field.templated
    if (!mode) {
      const value = Array.isArray(raw)
        ? textsOf(raw)
        : typeof raw === 'string'
          ? raw
          : ''
      return { ...base, value, missing: [], error: null }
    }
    const missing: string[] = []
    const one = (text: string): string | { error: string } => {
      const parsed = parse(text)
      if (!parsed.ok) return { error: parsed.message }
      const filled = preview(parsed.parts, values, mode)
      for (const path of filled.missing) {
        if (!missing.includes(path)) missing.push(path)
      }
      return filled.text
    }
    if (Array.isArray(raw)) {
      const list: string[] = []
      for (const item of textsOf(raw)) {
        const text = one(item)
        if (typeof text !== 'string') {
          return { ...base, value: null, missing: [], error: text.error }
        }
        list.push(text)
      }
      return { ...base, value: list, missing, error: null }
    }
    const text = one(typeof raw === 'string' ? raw : '')
    if (typeof text !== 'string') {
      return { ...base, value: null, missing: [], error: text.error }
    }
    return { ...base, value: text, missing, error: null }
  })
}

type Slot = { text: string; set: (text: string) => void }

function* stringSlots(message: Message): Generator<Slot> {
  for (const [key, value] of Object.entries(message)) {
    if (typeof value === 'string') {
      yield {
        text: value,
        set: (text) => {
          message[key] = text
        },
      }
    } else if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const item: unknown = value[index]
        if (typeof item === 'string') {
          yield {
            text: item,
            set: (text) => {
              value[index] = text
            },
          }
        }
      }
    }
  }
}

/** At most `maxBytes` of JSON: the longest text values are cut, with "…", until it fits. */
export function cappedJson(message: Message, maxBytes: number): string {
  const size = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value)).length
  const copy: Message = structuredClone(message)
  let excess = size(copy) - maxBytes
  while (excess > 0) {
    // The longest string, at the top level or in a list.
    let best: Slot | null = null
    for (const slot of stringSlots(copy)) {
      if (!best || slot.text.length > best.text.length) best = slot
    }
    if (!best || best.text.length <= 1) return JSON.stringify({})
    const keep = Math.max(0, best.text.length - excess - 1)
    best.set(`${best.text.slice(0, keep)}…`)
    excess = size(copy) - maxBytes
  }
  return JSON.stringify(copy)
}
