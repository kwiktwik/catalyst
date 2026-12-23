import { z } from 'zod'
import {
  equalBytes,
  fromBase64Url,
  signUnsubscribe,
  toBase64Url,
} from '../crypto'
import type { Bindings } from '../env'
import type { Recipient } from '../suppressions'

/**
 * The unsubscribe token: `<payload>.<signature>`. The payload is the base64url
 * of the JSON array `[product_id, medium, user_id]`, the signature an HMAC of
 * the payload's text. It never expires, and the same recipient always gets the
 * same token, so a retried send carries the same link.
 */

const encoder = new TextEncoder()
const payloadShape = z.tuple([z.string(), z.string(), z.string()])

async function createToken(
  env: Bindings,
  { productId, medium, userId }: Recipient,
): Promise<string> {
  const payload = toBase64Url(
    encoder.encode(JSON.stringify([productId, medium, userId])),
  )
  return `${payload}.${await signUnsubscribe(env.ENCRYPTION_KEY, payload)}`
}

/** Who the token is for, or `null` when Catalyst did not sign exactly this text. */
export async function readToken(
  env: Bindings,
  token: string,
): Promise<Recipient | null> {
  const [payload, signature, ...rest] = token.split('.')
  if (!payload || !signature || rest.length > 0) return null
  // Compared as text: the last base64url character has unused bits, so two
  // different signatures could decode to the same bytes.
  const expected = await signUnsubscribe(env.ENCRYPTION_KEY, payload)
  if (!equalBytes(encoder.encode(signature), encoder.encode(expected))) {
    return null
  }
  const [productId, medium, userId] = payloadShape.parse(
    JSON.parse(new TextDecoder().decode(fromBase64Url(payload))),
  )
  return { productId, medium, userId }
}

/** `<PUBLIC_URL>/u/<token>`, or `null` when the var `PUBLIC_URL` is not an address. */
export async function unsubscribeUrlFor(
  env: Bindings,
  recipient: Recipient,
): Promise<string | null> {
  if (!URL.canParse(env.PUBLIC_URL)) return null
  const token = await createToken(env, recipient)
  return new URL(`/u/${token}`, env.PUBLIC_URL).href
}
