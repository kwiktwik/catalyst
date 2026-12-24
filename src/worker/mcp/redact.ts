import { listChannels } from '../channels'
import type { Bindings } from '../env'
import { parseObject } from '../services/events'

/**
 * What no tool result may carry (docs/MCP.md): a working unsubscribe link, and
 * the addresses Catalyst knows of the people in the result. Every result goes
 * through `redact` on its way out (`tool.ts`).
 */

const linkText = '[unsubscribe link]'
const hidden = '••••'

/** An unsubscribe link longer than this is not one Catalyst made. */
const linkChars = 2200

/**
 * The token of an unsubscribe link (`unsubscribe/token.ts`): the base64url of
 * `["prod_…` always starts with `WyJ`. The dot may be written for a URL or for
 * HTML, and a stored text may have been cut inside the token.
 */
const tokenPattern =
  /WyJ[\w-]{10,2000}(?:(?:\.|%2[Ee]|&#46;|&#[xX]2[Ee];|\\u002[Ee])[\w-]{1,43}|(?=…|$))(?:(?:\/|%2[Ff]|&#47;|&#[xX]2[Ff];)resubscribe)?/g

/** Replaces each link whole, whatever host it is on, and a token by itself. */
function withoutLinks(text: string): string {
  let out = ''
  let done = 0
  for (const match of text.matchAll(tokenPattern)) {
    const from = Math.max(done, match.index - linkChars)
    let start = match.index
    while (start > from && !/[\s"'<>]/.test(text[start - 1] ?? '')) start--
    const before = text.slice(start, match.index)
    const http = before.toLowerCase().lastIndexOf('http')
    // Without a scheme, the word up to the token is the link when it has the path in it.
    const lead =
      http >= 0
        ? before.length - http
        : /(?:\/|%2F)u(?:\/|%2F)$/i.test(before)
          ? before.length
          : 0
    out += text.slice(done, match.index - lead) + linkText
    done = match.index + match[0].length
  }
  return out + text.slice(done)
}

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

type Mask = (text: string, whole: boolean) => string

/** Stored provider texts are cut at 200 characters or more, without a mark. */
const cutTextChars = 200

function last4(match: string): string {
  const text = /[a-z]/i.test(match) ? match : match.replace(/\D/g, '')
  return hidden + text.trim().slice(-4)
}

/** Masks these addresses in a text. `whole`: the text is one value, so a very short address can be told from chance. */
function maskOf(addresses: Iterable<string>): Mask {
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
    let out = full ? text.replace(full, last4) : text
    if (cut) {
      out = out.replace(cut.marked, hidden)
      if (text.length >= cutTextChars) out = out.replace(cut.atEnd, hidden)
    }
    return out
  }
}

/**
 * Names and times Catalyst made, and the ids tools need. They keep their value
 * unless they stand in customer data, where a `user_id` is whatever was sent.
 */
const plainKeys = new Set([
  'id',
  'event_id',
  'message_id',
  'user_id',
  'rule_id',
  'channel_id',
  'flow_id',
  'step_id',
  'run_id',
  'write_key_id',
  'approval_id',
  'approval_url',
  'next_before',
  'next_after',
  'url',
  'at',
])

function isPlain(key: string): boolean {
  return plainKeys.has(key) || key.endsWith('_at')
}

/** Everything a customer sent, or that was made from it, is under this key. */
export const dataKey = 'customer_data'

function clean(
  value: unknown,
  mask: Mask,
  place: { data: boolean; plain: boolean },
): unknown {
  if (typeof value === 'string') {
    const text = withoutLinks(value)
    return place.plain ? text : mask(text, true)
  }
  if (typeof value === 'number') {
    if (!place.data) return value
    const text = String(value)
    const masked = mask(text, true)
    return masked === text ? value : masked
  }
  if (Array.isArray(value)) {
    return value.map((item) => clean(item, mask, place))
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const data = place.data || key === dataKey
        const name = withoutLinks(key)
        return [
          // Customers choose the keys of their own objects.
          place.data ? mask(name, false) : name,
          clean(item, mask, { data, plain: !data && isPlain(key) }),
        ]
      }),
    )
  }
  return value
}

/** The result without unsubscribe links, and with these addresses masked to their last 4 characters. */
export function redact(value: unknown, addresses: Iterable<string>): unknown {
  return clean(value, maskOf(addresses), { data: false, plain: false })
}

/**
 * Every address Catalyst knows of these people: the traits the channel kinds
 * send to, and what their messages went to, in both spellings.
 */
export async function addressesOf(
  env: Bindings,
  productId: string,
  userIds: Iterable<string>,
): Promise<Set<string>> {
  const ids = [...new Set(userIds)]
  const found = new Set<string>()
  if (ids.length === 0) return found
  const people = JSON.stringify(ids)
  const [profiles, messages] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT traits FROM profiles
       WHERE product_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))`,
    ).bind(productId, people),
    env.DB.prepare(
      `SELECT DISTINCT to_address, provider_address FROM deliveries
       WHERE product_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))`,
    ).bind(productId, people),
  ])
  const add = (value: unknown) => {
    if (typeof value === 'string' || typeof value === 'number') {
      found.add(String(value))
    }
  }
  const kinds = listChannels()
  for (const row of profiles?.results ?? []) {
    const traits = parseObject(String(row.traits))
    for (const { recipientTrait } of kinds) {
      if (recipientTrait) add(traits[recipientTrait])
    }
  }
  for (const row of messages?.results ?? []) {
    add(row.to_address)
    add(row.provider_address)
  }
  return found
}

/**
 * A provider's own words about a channel name no person, so there is nobody to
 * look up: anything that looks like an email address or a phone number goes.
 */
export function maskAnyAddress(text: string): string {
  return text
    .replace(/[\w.+%-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g, last4)
    .replace(/\+?\d(?:[\s().-]{0,2}\d){7,}/g, last4)
}
