/**
 * Finding a known value in a text somebody else wrote, however it is written
 * there: an address in a tool's result (`mcp/redact.ts`), a sensitive value in
 * the words of a provider (`sensitive.ts`).
 */

export const hidden = '••••'

function escaped(char: string): string {
  return char.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')
}

/** One character of an address, as plain text, in a URL, in HTML or in JSON. */
function written(char: string): string {
  if (/[a-z0-9]/i.test(char)) return char
  const code = char.codePointAt(0) ?? 0
  const hex = code.toString(16)
  const forms = [
    escaped(char),
    // `encodeURIComponent` leaves some characters as they are, and throws on half a pair.
    code < 128
      ? `%${hex.padStart(2, '0')}`
      : [...new TextEncoder().encode(char)]
          .map((byte) => `%${byte.toString(16).padStart(2, '0')}`)
          .join(''),
    `&#0*${code};`,
    `&#x0*${hex};`,
    ...(code <= 0xffff ? [`\\\\u${hex.padStart(4, '0')}`] : []),
  ]
  return char === '@'
    ? `\\s*(?:${[...forms, '&commat;'].join('|')})\\s*`
    : `(?:${forms.join('|')})`
}

/** What people and forms put between the digits of a phone number. */
const between = '(?:[\\s().\\-/_\\u2010-\\u2015]|%20|%2D|&nbsp;){0,3}'

/** The digits of a phone number, or `null` for any other address. */
function phoneDigits(address: string): string | null {
  if (!/^[\s+().\-/_\u2010-\u2015\d]+$/.test(address)) return null
  const digits = address.replace(/\D/g, '')
  return digits.length >= 5 ? digits : null
}

/** An address longer than this is matched as it is written, and not when cut. */
const variantChars = 320
/** The least of a cut address that is still taken for it. */
const cutChars = 5

/** The patterns of one address: in full, and cut short at the end of a text. */
function patternsOf(address: string): { full: string; cut: string | null } {
  const digits = phoneDigits(address)
  if (digits) {
    // The country code may be left out: up to three digits, while seven stay.
    const optional = Math.min(3, Math.max(0, digits.length - 7))
    const chars = [...digits]
    const head = chars
      .slice(0, optional)
      .map((digit) => `(?:${digit}${between})?`)
      .join('')
    return {
      full: `\\+?${head}${chars.slice(optional).join(between)}`,
      cut: cutPattern(chars, between),
    }
  }
  const chars = [...address]
  if (chars.length > variantChars) {
    return { full: chars.map(escaped).join(''), cut: null }
  }
  const forms = chars.map(written)
  return { full: forms.join(''), cut: cutPattern(forms, '') }
}

/** At least `cutChars` characters from the start, and as many more as there are. */
function cutPattern(forms: string[], separator: string): string | null {
  if (forms.length <= cutChars) return null
  const rest = forms
    .slice(cutChars)
    .reduceRight((inner, form) => `(?:${separator}${form}${inner})?`, '')
  return forms.slice(0, cutChars).join(separator) + rest
}

export type Mask = (text: string, whole: boolean) => string

/** Stored provider texts are cut at 200 characters or more, without a mark. */
const cutTextChars = 200

export function last4(match: string): string {
  const text = /[a-z]/i.test(match) ? match : match.replace(/\D/g, '')
  return hidden + text.trim().slice(-4)
}

/**
 * Masks these addresses in a text. `whole`: the text is one value, so a very
 * short address can be told from chance. `shown` is what is left of one.
 */
export function maskOf(
  addresses: Iterable<string>,
  shown: (match: string) => string = last4,
): Mask {
  const known = [
    ...new Set([...addresses].map((one) => one.trim()).filter(Boolean)),
  ].sort((a, b) => b.length - a.length)
  if (known.length === 0) return (text) => text
  const short = new Set(known.filter((one) => one.length <= 4))
  const patterns = known.filter((one) => one.length > 4).map(patternsOf)
  const cuts = patterns.flatMap(({ cut }) => cut ?? [])
  const full =
    patterns.length > 0
      ? new RegExp(patterns.map((one) => one.full).join('|'), 'gi')
      : null
  const cut =
    cuts.length > 0
      ? {
          marked: new RegExp(`\\+?(?:${cuts.join('|')})(?=…)`, 'gi'),
          atEnd: new RegExp(`\\+?(?:${cuts.join('|')})$`, 'i'),
        }
      : null
  return (text, whole) => {
    if (whole && short.has(text.trim())) return hidden
    let out = full ? text.replace(full, shown) : text
    if (cut) {
      out = out.replace(cut.marked, hidden)
      if (text.length >= cutTextChars) out = out.replace(cut.atEnd, hidden)
    }
    return out
  }
}
