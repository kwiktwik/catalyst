import type { ChannelTemplate, Field, TemplateInput } from './types'

/**
 * Meta's template objects as `ChannelTemplate`, and a rule's message as the
 * `components` of a send. Used by `whatsapp-cloud.ts` only.
 */

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function strings(value: unknown): string[] {
  return list(value).filter((item): item is string => typeof item === 'string')
}

/** The message fields only the picker fills. The hand-typed ones are in `whatsapp-cloud.ts`. */
export const pickerFields: Field[] = [
  {
    key: 'body_param_names',
    label: 'Body variable names',
    type: 'list',
    required: false,
    pickerOnly: true,
  },
  {
    key: 'header_type',
    label: 'Header type',
    type: 'text',
    required: false,
    pickerOnly: true,
  },
  {
    key: 'header_param_name',
    label: 'Header variable name',
    type: 'text',
    required: false,
    pickerOnly: true,
  },
  {
    key: 'header_param',
    label: 'Header value',
    type: 'text',
    required: false,
    templated: 'text',
    pickerOnly: true,
  },
  {
    key: 'header_filename',
    label: 'Document file name',
    type: 'text',
    required: false,
    templated: 'text',
    pickerOnly: true,
  },
  {
    // One line per button that takes a value: `<index> url [<name>]` or `<index> copy_code`.
    key: 'button_slots',
    label: 'Buttons',
    type: 'list',
    required: false,
    pickerOnly: true,
  },
  {
    key: 'button_params',
    label: 'Button values',
    type: 'list',
    required: false,
    templated: 'text',
    pickerOnly: true,
  },
]

const mediaHeaders: Record<string, { type: string; label: string }> = {
  IMAGE: { type: 'image', label: 'Image' },
  VIDEO: { type: 'video', label: 'Video' },
  DOCUMENT: { type: 'document', label: 'Document' },
}

const statuses: Record<
  string,
  { label: string; tone: 'good' | 'waiting' | 'bad'; problem: string | null }
> = {
  APPROVED: { label: 'Approved', tone: 'good', problem: null },
  PENDING: {
    label: 'In review',
    tone: 'waiting',
    problem:
      'Meta has not approved this template yet. Wait for the approval, or choose another.',
  },
  IN_APPEAL: {
    label: 'In appeal',
    tone: 'waiting',
    problem:
      'Meta is reviewing an appeal for this template. Wait for the answer, or choose another.',
  },
  REJECTED: {
    label: 'Rejected',
    tone: 'bad',
    problem:
      'Meta rejected this template. Correct it in WhatsApp Manager and submit it again, or choose another.',
  },
  PAUSED: {
    label: 'Paused',
    tone: 'bad',
    problem:
      'Meta paused this template because people blocked or reported it. Choose another, or improve it in WhatsApp Manager.',
  },
  DISABLED: {
    label: 'Disabled',
    tone: 'bad',
    problem: 'Meta disabled this template. Choose another.',
  },
}

function statusOf(raw: string, rejected: string) {
  const known = statuses[raw]
  if (raw === 'REJECTED' && known && rejected && rejected !== 'NONE') {
    return {
      ...known,
      problem: `Meta rejected this template (${words(rejected)}). Correct it in WhatsApp Manager and submit it again, or choose another.`,
    }
  }
  return (
    known ?? {
      label: sentence(raw) || 'Unknown',
      tone: 'bad' as const,
      problem: 'Meta does not allow sending this template now. Choose another.',
    }
  )
}

function words(value: string): string {
  return value.toLowerCase().replaceAll('_', ' ')
}

function sentence(value: string): string {
  const lower = words(value)
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

type Variable = { name: string; tag: string }

/** Each variable once: numbered ones by number, named ones as they appear. */
function variablesOf(source: string): Variable[] {
  const found = new Map<string, Variable>()
  for (const match of source.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
    const name = match[1]
    if (name && !found.has(name)) found.set(name, { name, tag: match[0] })
  }
  const all = [...found.values()]
  return all.every((item) => /^\d+$/.test(item.name))
    ? all.sort((a, b) => Number(a.name) - Number(b.name))
    : all
}

const isNamed = (item: Variable) => !/^\d+$/.test(item.name)

function namedExample(params: unknown, name: string): string {
  const match = list(params)
    .map(record)
    .find((item) => item?.param_name === name)
  return text(match?.example)
}

/** One template of `GET /<account>/message_templates`, or `null` when it has no name. */
export function readTemplate(raw: unknown): ChannelTemplate | null {
  const source = record(raw)
  const name = text(source?.name)
  const language = text(source?.language)
  if (!source || !name) return null

  const parts: ChannelTemplate['parts'] = []
  const inputs: TemplateInput[] = []
  const set: ChannelTemplate['set'] = {}
  let unsupported: string | null = null

  for (const component of list(source.components).map(record)) {
    if (!component) continue
    const type = text(component.type).toUpperCase()
    const example = record(component.example)
    if (type === 'HEADER') {
      const format = text(component.format).toUpperCase()
      const media = mediaHeaders[format]
      const part = parts.length
      if (media) {
        const placeholder = '(link)'
        parts.push({ role: 'header', text: `${media.label}: ${placeholder}` })
        set.header_type = media.type
        inputs.push({
          key: 'header_param',
          label: `${media.label} link`,
          required: true,
          help: 'A public https:// link. Meta fetches the file for each message.',
          part,
          placeholder,
        })
        if (media.type === 'document') {
          inputs.push({
            key: 'header_filename',
            label: 'Document file name',
            required: false,
            help: 'What the person sees, for example invoice.pdf.',
            part,
            placeholder: '',
          })
        }
      } else if (format === 'TEXT' || format === '') {
        const body = text(component.text)
        parts.push({ role: 'header', text: body })
        const variable = variablesOf(body)[0]
        if (variable) {
          set.header_type = 'text'
          if (isNamed(variable)) set.header_param_name = variable.name
          inputs.push({
            key: 'header_param',
            label: `Header ${variable.tag}`,
            required: true,
            example:
              namedExample(example?.header_text_named_params, variable.name) ||
              strings(example?.header_text)[0],
            part,
            placeholder: variable.tag,
          })
        }
      } else {
        parts.push({ role: 'header', text: sentence(format) })
        unsupported ??= `a ${words(format)} header`
      }
    } else if (type === 'BODY') {
      const body = text(component.text)
      const part = parts.length
      parts.push({ role: 'body', text: body })
      const variables = variablesOf(body)
      if (variables.some(isNamed)) {
        set.body_param_names = variables.map((item) => item.name)
      }
      const samples = strings(list(example?.body_text)[0])
      variables.forEach((variable, index) => {
        inputs.push({
          key: 'body_params',
          index,
          label: `Body ${variable.tag}`,
          required: true,
          example:
            namedExample(example?.body_text_named_params, variable.name) ||
            samples[index],
          part,
          placeholder: variable.tag,
        })
      })
    } else if (type === 'FOOTER') {
      const footer = text(component.text)
      if (footer) parts.push({ role: 'footer', text: footer })
    } else if (type === 'BUTTONS') {
      const slots: string[] = []
      list(component.buttons)
        .map(record)
        .forEach((button, at) => {
          if (!button) return
          const kind = text(button.type).toUpperCase()
          const label = text(button.text)
          const part = parts.length
          const sample = strings(button.example)[0] ?? text(button.example)
          if (kind === 'URL') {
            const url = text(button.url)
            parts.push({ role: 'button', text: `${label} → ${url}` })
            const variable = variablesOf(url)[0]
            if (!variable) return
            inputs.push({
              key: 'button_params',
              index: slots.length,
              label: `"${label}" link ending`,
              required: true,
              example: sample,
              help: `Goes in place of ${variable.tag} in ${url}`,
              part,
              placeholder: variable.tag,
            })
            slots.push(
              isNamed(variable) ? `${at} url ${variable.name}` : `${at} url`,
            )
          } else if (kind === 'COPY_CODE') {
            const placeholder = '(code)'
            parts.push({
              role: 'button',
              text: `${label || 'Copy code'}: ${placeholder}`,
            })
            inputs.push({
              key: 'button_params',
              index: slots.length,
              label: 'Coupon code',
              required: true,
              example: sample,
              part,
              placeholder,
            })
            slots.push(`${at} copy_code`)
          } else {
            parts.push({ role: 'button', text: label || sentence(kind) })
            if (kind !== 'QUICK_REPLY' && kind !== 'PHONE_NUMBER') {
              unsupported ??= `a ${words(kind)} button`
            }
          }
        })
      if (slots.length > 0) set.button_slots = slots
    } else {
      unsupported ??= `a ${words(type)} part`
    }
  }

  const status = statusOf(
    text(source.status).toUpperCase(),
    text(source.rejected_reason),
  )
  return {
    id: `${name}/${language}`,
    name,
    language: language || null,
    category: sentence(text(source.category)) || null,
    ...(text(source.category).toUpperCase() === 'MARKETING'
      ? { marketing: true as const }
      : {}),
    status: { label: status.label, tone: status.tone },
    problem:
      status.problem ??
      (unsupported
        ? `Catalyst cannot send a template with ${unsupported} yet. Choose another.`
        : null),
    pick: { template_name: name, language },
    set,
    inputs,
    parts,
  }
}

function textParam(value: string, name: string | undefined): Json {
  return {
    type: 'text',
    ...(name ? { parameter_name: name } : {}),
    text: value,
  }
}

/**
 * A link ending as Meta takes it: percent-encoded, or the send is refused. `/`
 * is valid as it is in a path and a query, and an ending may be a longer path.
 * Half of a cut emoji cannot be encoded, so it becomes U+FFFD.
 */
function linkEnding(value: string): string {
  return encodeURIComponent(
    value.replace(/\p{Surrogate}/gu, '\uFFFD'),
  ).replaceAll('%2F', '/')
}

/** The `components` of a template send, or a sentence for a message that cannot be one. */
export function componentsOf(
  message: Json,
): { ok: true; components: Json[] } | { ok: false; reason: string } {
  const components: Json[] = []

  const headerType = text(message.header_type)
  const header = text(message.header_param)
  if (headerType === 'text') {
    components.push({
      type: 'header',
      parameters: [textParam(header, text(message.header_param_name))],
    })
  } else if (headerType) {
    if (!/^https?:\/\/\S+$/i.test(header)) {
      return {
        ok: false,
        reason: `The ${headerType} link of this message is not a web address.`,
      }
    }
    const filename = text(message.header_filename)
    components.push({
      type: 'header',
      parameters: [
        {
          type: headerType,
          [headerType]: {
            link: header,
            ...(headerType === 'document' && filename ? { filename } : {}),
          },
        },
      ],
    })
  }

  const params = strings(message.body_params)
  const names = strings(message.body_param_names)
  if (params.length > 0) {
    components.push({
      type: 'body',
      parameters: params.map((value, index) => textParam(value, names[index])),
    })
  }

  const values = strings(message.button_params)
  strings(message.button_slots).forEach((slot, at) => {
    const [index = '', kind, name] = slot.split(' ')
    const value = values[at] ?? ''
    components.push({
      type: 'button',
      sub_type: kind,
      index,
      parameters: [
        kind === 'copy_code'
          ? { type: 'coupon_code', coupon_code: value }
          : textParam(linkEnding(value), name),
      ],
    })
  })
  return { ok: true, components }
}
