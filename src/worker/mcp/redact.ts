import { listChannels } from '../channels'
import type { Bindings } from '../env'
import { last4, type Mask, maskOf } from '../mask'
import { parseObject } from '../services/events'

/**
 * What no tool result may carry (docs/MCP.md): a working unsubscribe link, and
 * the addresses Catalyst knows of the people in the result. Every result goes
 * through `redact` on its way out (`tool.ts`).
 */

const linkText = '[unsubscribe link]'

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
  // Of an id that was merged, the person it is part of; and old ids some rows still have.
  const theirs = `user_id IN (
    WITH named(id) AS (SELECT value FROM json_each(?2)),
      now(id) AS (SELECT id FROM named UNION
        SELECT m.into_user_id FROM named JOIN user_merges m ON m.product_id = ?1 AND m.user_id = named.id)
    SELECT id FROM now UNION ALL
    SELECT m.user_id FROM now JOIN user_merges m
      ON m.product_id = ?1 AND m.into_user_id = now.id AND m.finished_at IS NULL)`
  const [profiles, messages] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT traits FROM profiles
       WHERE product_id = ?1 AND ${theirs}`,
    ).bind(productId, people),
    env.DB.prepare(
      `SELECT DISTINCT to_address, provider_address FROM deliveries
       WHERE product_id = ?1 AND ${theirs}`,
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
