import { equalBytes, fromBase64, hmacSha256 } from '../crypto'
import { limits } from '../limits'
import type { CallbackInput, CallbackResult, ChannelUpdate } from './types'

/**
 * Resend's signed reports about emails it accepted: delivered, bounced, marked
 * as spam. Used by `email-resend.ts` only. The payloads:
 * https://resend.com/docs/webhooks/event-types. The signature is the one of
 * Svix: https://docs.svix.com/receiving/verifying-payloads/how-manual.
 */

const reasonChars = 500

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function bytes(base64: string): Uint8Array<ArrayBuffer> | null {
  try {
    return fromBase64(base64)
  } catch {
    return null
  }
}

/** The key in a signing secret (`whsec_` and base64), or `null` when it is none. */
export function signingKey(secret: string): Uint8Array<ArrayBuffer> | null {
  const [, encoded] = /^whsec_(.+)$/.exec(secret) ?? []
  const key = encoded ? bytes(encoded) : null
  return key && key.length > 0 ? key : null
}

/** Whether the raw body was signed with this key, a short while ago. */
async function isSigned(
  { headers, body, now }: Pick<CallbackInput, 'headers' | 'body' | 'now'>,
  key: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const id = headers.get('svix-id') ?? ''
  const seconds = headers.get('svix-timestamp') ?? ''
  if (id === '' || !/^\d{1,12}$/.test(seconds)) return false
  // A repeat after a failure is signed anew, with the time of that attempt.
  if (Math.abs(now - Number(seconds) * 1000) > limits.callbackAgeMs) {
    return false
  }
  const expected = await hmacSha256(key, `${id}.${seconds}.${body}`)
  // More than one while the secret is being replaced.
  return (headers.get('svix-signature') ?? '').split(' ').some((signature) => {
    const [version, value] = signature.split(',')
    const given = version === 'v1' && value ? bytes(value) : null
    return given !== null && equalBytes(given, expected)
  })
}

/** Resend's sentence, and the first answer of the other mail server when it has one. */
function bounceReason(bounce: Json | null): string {
  const said = text(bounce?.message) || 'The email could not be delivered.'
  const codes = bounce?.diagnosticCode
  const code = Array.isArray(codes) ? text(codes[0]) : ''
  return (code ? `${said} (${code})` : said).slice(0, reasonChars)
}

function updateOf(payload: Json | null): ChannelUpdate | null {
  const data = record(payload?.data)
  const providerMessageId = text(data?.email_id)
  if (providerMessageId === '') return null
  const base = {
    type: 'receipt' as const,
    providerMessageId,
    at: Date.parse(text(payload?.created_at)),
  }
  switch (payload?.type) {
    case 'email.delivered':
      return { ...base, status: 'delivered' }
    case 'email.complained':
      return { ...base, status: 'complained' }
    case 'email.bounced': {
      const bounce = record(data?.bounce)
      return {
        ...base,
        status: 'bounced',
        reason: bounceReason(bounce),
        // `Transient`, `Undetermined` and whatever comes later: only what is surely for good stops an address.
        ...(bounce?.type === 'Permanent' ? {} : { temporary: true as const }),
      }
    }
    // Resend did not even try: the address is on its own list of dead ones.
    case 'email.suppressed':
      return {
        ...base,
        status: 'bounced',
        reason: bounceReason(record(data?.suppressed)),
      }
    default:
      return null
  }
}

export async function receiveReports(
  input: CallbackInput,
): Promise<CallbackResult> {
  const key = signingKey(text(input.config.signing_secret))
  if (input.method !== 'POST' || !key || !(await isSigned(input, key))) {
    return { status: 403, updates: [] }
  }
  let payload: unknown
  try {
    payload = JSON.parse(input.body)
  } catch {
    return { status: 400, updates: [] }
  }
  const update = updateOf(record(payload))
  return { status: 200, updates: update ? [update] : [] }
}
