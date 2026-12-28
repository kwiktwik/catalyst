import type { Bindings } from './env'
import { hidden, maskOf } from './mask'
import { escapeHtml } from './template'

/**
 * Sensitive values (docs/EVENTS.md, "Sensitive values"): a product lists
 * properties and traits, and Catalyst shows dots in their place on every
 * screen, in every tool's result and in the stored copy of a message. They
 * still work in conditions and are still sent, so only what shows a value asks
 * here, never what decides with it.
 */

type Json = Record<string, unknown>

export type Sensitive = {
  /** As a person listed them: `properties.card`, `traits.phone`. */
  keys: readonly string[]
  /** Dots in place of the value at `path`, or of the parts of it that are listed. Nothing, `null` and an empty text stay, so a missing value still reads as missing. */
  shown(value: unknown, path: string): unknown
  /** Whether nothing at `path`, above it or below it is listed. */
  shows(path: string): boolean
  properties(properties: Json): Json
  traits(traits: Json): Json
  /**
   * A provider's own words, without the listed values of this event and person.
   * `null` when they cannot be looked for: some are listed, and what the message
   * was filled in with is not known any more (`null` in `from`).
   */
  words(
    text: string,
    from: { properties: Json | null; traits: Json | null },
  ): string | null
}

/**
 * Where `path` stands to a listed key: `at` it or below, or `above` it. The
 * places of a list may be left out of the key: `properties.items.phone` is the
 * phone of every item.
 */
function standing(path: string[], key: string[]): 'at' | 'above' | null {
  const [step, ...deeper] = path
  const [listed, ...rest] = key
  if (listed === undefined) return 'at'
  if (step === undefined) return 'above'
  const found = step === listed ? standing(deeper, rest) : null
  if (found !== null) return found
  return /^\d+$/.test(step) ? standing(deeper, key) : null
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

/** The texts of everything in a value. */
function* textsIn(value: unknown): Generator<string> {
  if (isObject(value)) {
    for (const item of Object.values(value)) yield* textsIn(item)
  } else if (value !== null && value !== undefined) yield String(value)
}

/** A value longer than this is looked for in parts: a provider quotes a piece of it. */
const partChars = 300
/** Provider texts are at most 500 characters, so what comes later is in none. */
const wordsChars = 1500
/** A text this short is found only where it stands by itself. */
const shortChars = 4

/** The ways a value may stand in somebody's answer, longer ones in parts. */
function* spellings(value: string): Generator<string> {
  const text = value.slice(0, wordsChars)
  for (const one of new Set([
    text,
    JSON.stringify(text).slice(1, -1),
    escapeHtml(text),
  ])) {
    for (let at = 0; at < one.length; at += partChars) {
      yield one.slice(at, at + partChars)
    }
  }
}

/** Dots in place of these values in a text. */
function withoutValues(text: string, values: Iterable<string>): string {
  const known = [...new Set(values)].filter((value) => value.trim() !== '')
  const long = known.filter((value) => value.trim().length > shortChars)
  let out = maskOf(
    long.flatMap((value) => [...spellings(value)]),
    () => hidden,
  )(text, false)
  const short = known
    .filter((value) => value.trim().length <= shortChars)
    .map((value) => value.trim().replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&'))
  if (short.length > 0) {
    out = out.replace(
      new RegExp(
        `(?<![\\p{L}\\p{N}])(?:${short.join('|')})(?![\\p{L}\\p{N}])`,
        'gu',
      ),
      hidden,
    )
  }
  return out
}

export function sensitiveFrom(keys: readonly string[]): Sensitive {
  const listed = keys.map((key) => key.split('.'))

  const shown = (value: unknown, path: string[]): unknown => {
    if (value === undefined || value === null || value === '') return value
    let above = false
    for (const key of listed) {
      const found = standing(path, key)
      if (found === 'at') return hidden
      if (found === 'above') above = true
    }
    if (!above || !isObject(value)) return value
    if (Array.isArray(value)) {
      return value.map((item, index) => shown(item, [...path, String(index)]))
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        // A key of the customer may have a dot in it.
        shown(item, [...path, ...key.split('.')]),
      ]),
    )
  }

  /** What `shown` hides, instead of what it leaves. */
  function* hiddenIn(value: unknown, path: string[]): Generator<string> {
    const places = listed.map((key) => standing(path, key))
    if (places.includes('at')) yield* textsIn(value)
    else if (places.includes('above') && isObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        yield* hiddenIn(item, [...path, ...key.split('.')])
      }
    }
  }

  return {
    keys,
    shown: (value, path) => shown(value, path.split('.')),
    shows: (path) => {
      // A long path is stored cut (`outcomes.ts`): it may be any that starts so.
      const start = path.endsWith('…') ? path.slice(0, -1) : null
      return !keys.some(
        (key, index) =>
          standing(path.split('.'), listed[index] ?? []) !== null ||
          (start !== null && key.startsWith(start)),
      )
    },
    properties: (properties) => shown(properties, ['properties']) as Json,
    traits: (traits) => shown(traits, ['traits']) as Json,
    words: (text, from) => {
      if (listed.length === 0) return text
      const values: string[] = []
      for (const part of ['properties', 'traits'] as const) {
        if (!listed.some(([first]) => first === part)) continue
        if (from[part] === null) return null
        values.push(...hiddenIn(from[part], [part]))
      }
      return withoutValues(text, values)
    },
  }
}

/** `products.sensitive_keys`. Written by `setSensitiveKeys` only. */
export function sensitiveOf(stored: string | null | undefined): Sensitive {
  return sensitiveFrom(stored ? (JSON.parse(stored) as string[]) : [])
}

export async function readSensitive(
  env: Bindings,
  productId: string,
): Promise<Sensitive> {
  const row = await env.DB.prepare(
    'SELECT sensitive_keys FROM products WHERE id = ?1',
  )
    .bind(productId)
    .first<{ sensitive_keys: string | null }>()
  return sensitiveOf(row?.sensitive_keys)
}
