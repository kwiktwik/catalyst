import { equalBytes, hmacSha256Hex } from '../crypto'
import type { CallbackInput, CallbackResult, ChannelUpdate } from './types'

/**
 * Meta's calls to the callback URL: the handshake when the URL is saved, then
 * signed POSTs with message statuses, people's replies and what they set for
 * marketing messages inside WhatsApp. Used by
 * `whatsapp-cloud.ts` only.
 */

/** Meta holds a marketing message back from someone who got many, whoever sent them. Later it may take it. */
export const notNowCode = 131049

/** The person stopped marketing messages of this business inside WhatsApp. */
export const optedOutCode = 131050

/** The ways a message can go: `deliveries.route`. */
export const routes = {
  messages: 'WhatsApp Cloud API',
  marketing_messages: 'Marketing Messages API',
}

/** The way Meta really sent it, from what it charges for. It may route a marketing message through the Cloud API by itself. */
function routeOf(status: Json): keyof typeof routes | undefined {
  switch (record(status.pricing)?.category) {
    case 'marketing_lite':
      return 'marketing_messages'
    case 'marketing':
      return 'messages'
  }
}

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null
}

function records(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.map(record).filter((item): item is Json => item !== null)
    : []
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

const encoder = new TextEncoder()

function equalText(a: string, b: string): boolean {
  return equalBytes(encoder.encode(a), encoder.encode(b))
}

/** "Stop promotions" is the label of Meta's own opt-out button. */
const stopWords = [
  'stop',
  'stop all',
  'stopall',
  'stop promotions',
  'unsubscribe',
  'opt out',
  'optout',
]
const startWords = ['start', 'unstop', 'subscribe', 'opt in', 'optin']

/** The whole reply in lower case, with punctuation as spaces: "STOP!" is "stop", "please stop by" is not. */
function plain(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim()
}

function replyMeaning(
  reply: string,
  extraStopWords: string[],
): 'opt_out' | 'opt_in' | null {
  const said = plain(reply)
  if (said === '') return null
  if ([...stopWords, ...extraStopWords.map(plain)].includes(said)) {
    return 'opt_out'
  }
  return startWords.includes(said) ? 'opt_in' : null
}

/** What the person wrote or the label of the button they pressed. */
function replyText(message: Json): string {
  const interactive = record(message.interactive)
  return (
    text(record(message.text)?.body) ||
    text(record(message.button)?.text) ||
    text(record(interactive?.button_reply)?.title)
  )
}

/** Meta sends unix seconds, as text or as a number. */
function timeOf(value: unknown): number {
  return Number(value) * 1000
}

function receiptOf(
  status: Json,
  normalise: (raw: string) => string | null,
): ChannelUpdate | null {
  const id = text(status.id)
  const name = text(status.status)
  if (!id) return null
  const base = {
    type: 'receipt' as const,
    providerMessageId: id,
    at: timeOf(status.timestamp),
    route: routeOf(status),
  }
  if (name === 'delivered' || name === 'read') return { ...base, status: name }
  if (name === 'played') return { ...base, status: 'read' }
  if (name !== 'failed') return null
  const error = records(status.errors)[0]
  return {
    ...base,
    status: 'failed',
    reason: (
      text(error?.message) ||
      text(error?.title) ||
      'WhatsApp could not deliver the message.'
    ).slice(0, 300),
    detail: text(record(error?.error_data)?.details).slice(0, 500) || undefined,
    ...(error?.code === notNowCode ? { notNow: true } : {}),
    ...(error?.code === optedOutCode
      ? { optedOut: true, address: normalise(text(status.recipient_id)) }
      : {}),
  }
}

/** What a person set for marketing messages inside WhatsApp. No number when Meta hides it. */
function preferenceOf(
  preference: Json,
  normalise: (raw: string) => string | null,
): ChannelUpdate | null {
  if (preference.category !== 'marketing_messages') return null
  const { value } = preference
  if (value !== 'stop' && value !== 'resume') return null
  return {
    type: value === 'stop' ? 'opt_out' : 'opt_in',
    source: 'provider',
    address: normalise(text(preference.wa_id)),
    providerMessageId: null,
    at: timeOf(preference.timestamp),
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

export async function receiveCallback(
  { method, url, headers, body, config, token, peers }: CallbackInput,
  normalise: (raw: string) => string | null,
): Promise<CallbackResult> {
  const refused: CallbackResult = { status: 403, updates: [] }
  if (method === 'GET') {
    const query = url.searchParams
    if (
      query.get('hub.mode') !== 'subscribe' ||
      !equalText(query.get('hub.verify_token') ?? '', token)
    ) {
      return refused
    }
    return {
      status: 200,
      body: query.get('hub.challenge') ?? '',
      updates: [],
    }
  }

  const secret = text(config.app_secret).trim()
  if (!secret) return refused
  const expected = `sha256=${await hmacSha256Hex(secret, body)}`
  if (!equalText(headers.get('x-hub-signature-256') ?? '', expected)) {
    return refused
  }

  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return { status: 400, updates: [] }
  }
  // One Meta app has one callback URL for all its numbers: a reply or a
  // preference counts only when it is about a number of this product.
  const stopWordsOf = new Map(
    peers.map((peer) => [text(peer.phone_number_id), strings(peer.stop_words)]),
  )
  const updates: ChannelUpdate[] = []
  for (const entry of records(record(payload)?.entry)) {
    for (const change of records(entry.changes)) {
      const value = record(change.value)
      const numberId = text(record(value?.metadata)?.phone_number_id)
      if (change.field === 'user_preferences' && stopWordsOf.has(numberId)) {
        for (const preference of records(value?.user_preferences)) {
          const update = preferenceOf(preference, normalise)
          if (update) updates.push(update)
        }
      }
      if (change.field !== 'messages') continue
      for (const status of records(value?.statuses)) {
        const receipt = receiptOf(status, normalise)
        if (receipt) updates.push(receipt)
      }
      const extra = stopWordsOf.get(numberId)
      if (!extra) continue
      for (const message of records(value?.messages)) {
        const meaning = replyMeaning(replyText(message), extra)
        if (!meaning) continue
        updates.push({
          type: meaning,
          address: normalise(text(message.from)),
          providerMessageId: text(record(message.context)?.id) || null,
          at: timeOf(message.timestamp),
        })
      }
    }
  }
  return { status: 200, updates }
}
