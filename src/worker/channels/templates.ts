import type { ChannelTemplate, Field, TemplateInput } from './types'

/**
 * What the API and the screens both need to know about a provider's
 * templates. Pure, and names no kind.
 */

type Message = Record<string, unknown>

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function isEmpty(value: unknown): boolean {
  return (
    value == null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  )
}

/** The fields a template sets by itself: filled by the picker, never typed. */
function setKeys(fields: Field[]): string[] {
  return fields
    .filter((field) => field.pickerOnly && !field.templated)
    .map((field) => field.key)
}

/** The template a message names, or `null`. */
export function templateOf(
  templates: ChannelTemplate[],
  message: Message,
): ChannelTemplate | null {
  return (
    templates.find((template) =>
      Object.entries(template.pick).every(
        ([key, value]) => message[key] === value,
      ),
    ) ?? null
  )
}

/** A new message for a template, with nothing filled in yet. */
export function messageFor(template: ChannelTemplate): Message {
  return { ...template.pick, ...template.set }
}

export function inputValue(message: Message, input: TemplateInput): string {
  const raw = message[input.key]
  const value =
    input.index === undefined
      ? raw
      : Array.isArray(raw)
        ? raw[input.index]
        : undefined
  return typeof value === 'string' ? value : ''
}

export function withInput(
  message: Message,
  input: TemplateInput,
  value: string,
): Message {
  if (input.index === undefined) return { ...message, [input.key]: value }
  const raw = message[input.key]
  const list: string[] = Array.isArray(raw) ? [...raw] : []
  while (list.length <= input.index) list.push('')
  list[input.index] = value
  return { ...message, [input.key]: list }
}

/** The error code's field: `body_params.1` for a value of a list, else the key. */
export function inputField(input: TemplateInput): string {
  return input.index === undefined ? input.key : `${input.key}.${input.index}`
}

/**
 * The message with what its template sets filled in, when the message has none
 * of it: a caller of the API may send only the template's name and the values.
 */
export function completeMessage(
  template: ChannelTemplate,
  fields: Field[],
  message: Message,
): Message {
  return setKeys(fields).every((key) => isEmpty(message[key]))
    ? { ...message, ...template.set }
    : message
}

/** Why a message would be refused with this template, and the field to show it at. `null` when it fits. */
export function templateProblem(
  template: ChannelTemplate | null,
  fields: Field[],
  message: Message,
  transactional = false,
): { field: string; message: string } | null {
  const first = fields[0]?.key ?? ''
  if (!template) {
    return {
      field: first,
      message:
        "This template is not on the channel's account, or not in this language. Choose another.",
    }
  }
  const pickKey = Object.keys(template.pick)[0] ?? first
  if (template.problem) return { field: pickKey, message: template.problem }
  if (transactional && template.marketing) {
    return {
      field: pickKey,
      message:
        'The provider lists this template as marketing, so this message cannot be transactional. Choose another template, or make it a marketing message.',
    }
  }
  for (const key of setKeys(fields)) {
    const wanted = template.set[key]
    if (isEmpty(wanted) && isEmpty(message[key])) continue
    if (!same(wanted, message[key])) {
      return {
        field: pickKey,
        message:
          'This template changed since it was chosen. Choose it again and fill in its values.',
      }
    }
  }
  const counts = new Map<string, number>()
  for (const input of template.inputs) {
    if (input.index !== undefined) {
      counts.set(
        input.key,
        Math.max(counts.get(input.key) ?? 0, input.index + 1),
      )
    }
    if (input.required && inputValue(message, input).trim() === '') {
      return { field: inputField(input), message: `Fill in ${input.label}.` }
    }
  }
  const taken = new Set(template.inputs.map((input) => input.key))
  for (const field of fields) {
    if (!field.templated) continue
    const value = message[field.key]
    if (isEmpty(value)) continue
    const count = counts.get(field.key) ?? 0
    if (!taken.has(field.key)) {
      return {
        field: field.key,
        message: `This template takes no ${field.label.toLowerCase()}.`,
      }
    }
    if (Array.isArray(value) && value.length > count) {
      return {
        field: field.key,
        message: `This template takes ${count} ${count === 1 ? 'value' : 'values'} here, not ${value.length}.`,
      }
    }
  }
  return null
}

/**
 * One part's text with its values in place, in one pass. An empty value leaves
 * the placeholder. Where two placeholders start together the longer one wins,
 * so one that begins with another is never cut.
 */
export function filledPart(
  template: ChannelTemplate,
  part: number,
  textFor: (input: TemplateInput) => string,
): string {
  const inputs = template.inputs.filter(
    (input) => input.part === part && input.placeholder !== '',
  )
  let rest = template.parts[part]?.text ?? ''
  let out = ''
  while (rest !== '') {
    let next: { at: number; input: TemplateInput } | null = null
    for (const input of inputs) {
      const at = rest.indexOf(input.placeholder)
      if (at === -1) continue
      if (
        next === null ||
        at < next.at ||
        (at === next.at &&
          input.placeholder.length > next.input.placeholder.length)
      ) {
        next = { at, input }
      }
    }
    if (next === null) return out + rest
    const { at, input } = next
    out += rest.slice(0, at) + (textFor(input) || input.placeholder)
    rest = rest.slice(at + input.placeholder.length)
  }
  return out
}
