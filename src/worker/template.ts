/**
 * `{{ }}` message templates (PRD section 6, "Rules").
 *
 * A tag is `{{ path }}` or `{{ path | default: "text" }}`. Paths:
 * `event.name`, `event.properties.<key>…`, `user.id`, `user.traits.<key>…`,
 * `product.name`, `unsubscribe_url`. No logic, no loops, one pass: a value
 * that itself contains `{{ }}` is put in as it is and never rendered again.
 * In an `html` field every value, defaults included, is HTML-escaped.
 *
 * A value is missing when it is absent, `null` or the empty string. A missing
 * value takes the tag's default; with no default, `render` reports the path.
 */

export type TemplateMode = 'text' | 'html'

export type Part =
  | { type: 'text'; text: string }
  | { type: 'var'; path: string; fallback: string | null }

export type ParseResult =
  | { ok: true; parts: Part[] }
  | {
      ok: false
      /** 0-based index of the `{{` that opens the bad tag. */
      position: number
      message: string
    }

export type RenderResult =
  { ok: true; text: string } | { ok: false; missing: string }

/** What a template may read. Built once per send from the event, the profile and the product. */
export type TemplateValues = {
  event: { name: string; properties: Record<string, unknown> }
  user: { id: string; traits: Record<string, unknown> }
  product: { name: string }
  unsubscribe_url: string | null
  /** Dots in place of a sensitive value (`sensitive.ts`). Left out for a message that is sent. */
  shown?: (value: unknown, path: string) => unknown
}

/** The fixed paths, and the two roots that take any key below them. */
export const templatePaths = [
  'event.name',
  'user.id',
  'product.name',
  'unsubscribe_url',
] as const
export const templateRoots = ['event.properties.', 'user.traits.'] as const

const segment = /^[A-Za-z0-9_-]+$/

function knownPath(path: string): boolean {
  if ((templatePaths as readonly string[]).includes(path)) return true
  for (const root of templateRoots) {
    if (path.startsWith(root)) {
      return path
        .slice(root.length)
        .split('.')
        .every((s) => segment.test(s))
    }
  }
  return false
}

// Inside one tag: a path, then optionally `| default: "text"` (or 'text').
const tagBody =
  /^\s*([A-Za-z0-9_.-]+)\s*(?:\|\s*default\s*:\s*(?:"([^"]*)"|'([^']*)')\s*)?$/

/** Splits a template into text and variables, or says where the first bad tag starts. */
export function parse(template: string): ParseResult {
  const parts: Part[] = []
  let at = 0
  while (at < template.length) {
    const open = template.indexOf('{{', at)
    if (open === -1) {
      parts.push({ type: 'text', text: template.slice(at) })
      break
    }
    if (open > at) parts.push({ type: 'text', text: template.slice(at, open) })
    const close = template.indexOf('}}', open + 2)
    const nextOpen = template.indexOf('{{', open + 2)
    if (close === -1 || (nextOpen !== -1 && nextOpen < close)) {
      return {
        ok: false,
        position: open,
        message: `The {{ at character ${open + 1} is never closed with }}.`,
      }
    }
    const inner = template.slice(open + 2, close)
    const match = tagBody.exec(inner)
    const path = match?.[1]
    if (!match || !path) {
      return {
        ok: false,
        position: open,
        message: `The tag at character ${open + 1} is not valid. Write {{ user.traits.first_name }} or {{ user.traits.first_name | default: "there" }}.`,
      }
    }
    if (!knownPath(path)) {
      return {
        ok: false,
        position: open,
        message: `"${path}" at character ${open + 1} is not a variable. Use event.name, event.properties.…, user.id, user.traits.…, product.name or unsubscribe_url.`,
      }
    }
    parts.push({ type: 'var', path, fallback: match[2] ?? match[3] ?? null })
    at = close + 2
  }
  return { ok: true, parts }
}

/** The value at a dotted path, or `undefined`. */
function lookup(values: TemplateValues, path: string): unknown {
  let current: unknown = values
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined
    if (!Object.hasOwn(current, key)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function asText(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return JSON.stringify(value)
}

/** The text a variable is filled in with, `null` when it is missing. */
function textAt(values: TemplateValues, path: string): string | null {
  const value = lookup(values, path)
  if (!values.shown || !templateRoots.some((root) => path.startsWith(root))) {
    return asText(value)
  }
  // `properties.…` and `traits.…`, as in a condition.
  return asText(values.shown(value, path.slice(path.indexOf('.') + 1)))
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

type Filled = { text: string; missing: string[] }

/** One pass over the parts. A missing variable with no default stays as its tag and is listed. */
function fill(
  parts: Part[],
  values: TemplateValues,
  mode: TemplateMode,
): Filled {
  let text = ''
  const missing: string[] = []
  for (const part of parts) {
    if (part.type === 'text') {
      text += part.text
      continue
    }
    const value = textAt(values, part.path) ?? part.fallback
    if (value === null) {
      if (!missing.includes(part.path)) missing.push(part.path)
      text += `{{ ${part.path} }}`
      continue
    }
    text += mode === 'html' ? escapeHtml(value) : value
  }
  return { text, missing }
}

/** The rendered text, or the path of the first variable that has no value and no default. */
export function render(
  parts: Part[],
  values: TemplateValues,
  mode: TemplateMode,
): RenderResult {
  const filled = fill(parts, values, mode)
  const first = filled.missing[0]
  if (first !== undefined) return { ok: false, missing: first }
  return { ok: true, text: filled.text }
}

/** For the rule editor: the text with each missing variable left as its tag, and every missing path. */
export function preview(
  parts: Part[],
  values: TemplateValues,
  mode: TemplateMode,
): Filled {
  return fill(parts, values, mode)
}
