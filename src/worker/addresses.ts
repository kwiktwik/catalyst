import { type ChannelAdapter, listChannels } from './channels'
import type { Bindings } from './env'

/** Finding people by the address a channel kind sends to. */

/** The address in `traits[recipientTrait]`: a non-empty string, or a number written out. */
export function addressOf(
  traits: Record<string, unknown>,
  trait: string,
): string | null {
  const value = traits[trait]
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** The kind's one spelling of an address, or `null` when it is not one. */
export function addressSpelling(
  adapter: ChannelAdapter,
  raw: string,
): string | null {
  return adapter.normaliseAddress
    ? adapter.normaliseAddress(raw)
    : raw.trim() || null
}

/** The kind that says how an address of this medium is written and which trait holds it. `null`: the medium has no addresses. */
export function addressKind(medium: string): ChannelAdapter | null {
  return (
    listChannels().find(
      (adapter) => adapter.medium === medium && adapter.recipientTrait !== null,
    ) ?? null
  )
}

/** The addresses these users have on this medium now, each once and in its one spelling. */
export async function addressesOf(
  env: Bindings,
  productId: string,
  medium: string,
  userIds: string[],
): Promise<string[]> {
  const adapter = addressKind(medium)
  if (!adapter || userIds.length === 0) return []
  const { results } = await env.DB.prepare(
    `SELECT CAST(json_extract(traits, ?3) AS TEXT) AS address FROM profiles
     WHERE product_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))`,
  )
    .bind(productId, JSON.stringify(userIds), `$."${adapter.recipientTrait}"`)
    .all<{ address: string | null }>()
  const spelled = results.flatMap(
    (row) => (row.address && addressSpelling(adapter, row.address)) || [],
  )
  return [...new Set(spelled)]
}

/** `expression` in lower case, without what people put between the digits of a phone number. */
function bare(expression: string): string {
  return ['32', '9', '160', '43', '45', '46', '40', '41'].reduce(
    (sql, code) => `replace(${sql}, char(${code}), '')`,
    `lower(CAST(${expression} AS TEXT))`,
  )
}

/**
 * The users whose trait holds this address, however it is written. It reads
 * the product's profiles, which is fine for something as rare as a `STOP`, a
 * test send or a person looking someone up.
 */
export async function usersWithAddress(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  raw: string,
): Promise<string[]> {
  const address = addressSpelling(adapter, raw)
  if (address === null || !adapter.recipientTrait) return []
  const { results } = await env.DB.prepare(
    `SELECT user_id, CAST(json_extract(traits, ?2) AS TEXT) AS address FROM profiles
     WHERE product_id = ?1 AND ${bare('json_extract(traits, ?2)')} = ${bare('?3')}`,
  )
    .bind(productId, `$."${adapter.recipientTrait}"`, address)
    .all<{ user_id: string; address: string }>()
  return results
    .filter((row) => addressSpelling(adapter, row.address) === address)
    .map((row) => row.user_id)
}
