import { limits } from '../limits'
import { registerChannel } from './registry'
import type { ChannelAdapter, SendResult } from './types'

/**
 * Kind `whatsapp_cloud`: sends an approved template through Meta's WhatsApp
 * Cloud API with the customer's own phone number id and token.
 * What the customer needs and the result table: docs/CHANNELS.md.
 */

/** The Graph API version every call uses. Change it here only. */
export const graphApiVersion = 'v26.0'
const graphBase = `https://graph.facebook.com/${graphApiVersion}`

const detailChars = 500
const phoneDigits = { min: 8, max: 15 }

type WhatsAppConfig = { phoneNumberId: string; accessToken: string }

function readConfig(config: Record<string, unknown>): WhatsAppConfig {
  return {
    phoneNumberId:
      typeof config.phone_number_id === 'string'
        ? config.phone_number_id.trim()
        : '',
    accessToken:
      typeof config.access_token === 'string' ? config.access_token.trim() : '',
  }
}

/**
 * The number as Meta wants it: digits only, country code first. Strips `+`,
 * spaces, dashes, dots and brackets; anything else, or fewer than 8 or more
 * than 15 digits, is `null`.
 */
export function normalisePhone(raw: string): string | null {
  const digits = raw.replace(/[\s+\-.()]/g, '')
  if (!/^\d+$/.test(digits)) return null
  if (digits.length < phoneDigits.min || digits.length > phoneDigits.max) {
    return null
  }
  return digits
}

/** Meta's error object, as much of it as Catalyst reads. */
type MetaError = { code: number | null; message: string; details: string }

type Answer =
  | { kind: 'status'; status: number; json: unknown; text: string }
  | { kind: 'timeout' }
  | { kind: 'network'; message: string }

async function call(
  url: string,
  token: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
): Promise<Answer> {
  try {
    const response = await fetch(url, {
      method: init.method,
      signal: AbortSignal.timeout(limits.sendTimeoutMs),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await response.text().catch(() => '')
    let json: unknown = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { kind: 'status', status: response.status, json, text }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      return { kind: 'timeout' }
    }
    return {
      kind: 'network',
      message: error instanceof Error ? error.message : 'unknown error',
    }
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function metaError(json: unknown): MetaError | null {
  const error = record(record(json)?.error)
  if (!error) return null
  const data = record(error.error_data)
  return {
    code: typeof error.code === 'number' ? error.code : null,
    message:
      typeof error.message === 'string' && error.message.trim() !== ''
        ? error.message.trim()
        : '',
    details:
      typeof data?.details === 'string'
        ? data.details.slice(0, detailChars)
        : '',
  }
}

/** Rate, throughput and temporary-outage codes: the same message may go later. */
const retryableCodes = new Set([
  2, // temporary downtime or overload
  4, // app call rate limit
  80007, // WhatsApp Business Account rate limit
  130429, // message throughput limit
  131000, // unknown error, retry
  131016, // service temporarily unavailable
  131048, // spam rate limit on this number
  131056, // too many messages to the same recipient
  133004, // server temporarily unavailable
])

/** Every later message on this channel fails too, whoever it is for: the token or the number no longer works. */
function isBrokenCode(code: number): boolean {
  return (
    code === 0 || // token invalidated
    code === 3 || // missing capability
    code === 10 || // permission not granted or removed
    code === 190 || // access token expired or revoked
    (code >= 200 && code <= 299) || // permission not granted or removed
    code === 33 || // business phone number deleted
    code === 368 || // account restricted for a policy violation
    code === 131005 || // permission not granted or removed
    code === 131031 // business account locked or disabled
  )
}

const timeoutSentence = `Meta did not answer within ${limits.sendTimeoutMs / 1000} seconds.`

function networkSentence(message: string): string {
  return `Meta could not be reached (${message}).`
}

/** Meta's own message, or a sentence with the status when it sent none. */
function metaSentence(status: number, error: MetaError | null): string {
  if (error?.message) return error.message
  return `Meta answered ${status}.`
}

/** The table in docs/CHANNELS.md, kind `whatsapp_cloud`. */
export function resultOf(answer: Answer): SendResult {
  if (answer.kind === 'timeout') {
    return { ok: false, retryable: true, reason: timeoutSentence }
  }
  if (answer.kind === 'network') {
    return {
      ok: false,
      retryable: true,
      reason: networkSentence(answer.message),
    }
  }
  const { status, json, text } = answer
  if (status >= 200 && status < 300) {
    const messages = record(json)?.messages
    const first = Array.isArray(messages) ? record(messages[0]) : null
    const id = typeof first?.id === 'string' ? first.id : null
    return { ok: true, providerMessageId: id }
  }
  const error = metaError(json)
  const reason = metaSentence(status, error)
  const detail =
    (error ? error.details : text.slice(0, detailChars)) || undefined
  const code = error?.code ?? null
  if (code !== null && isBrokenCode(code)) {
    return { ok: false, retryable: false, reason, detail, channelBroken: true }
  }
  if (
    (code !== null && retryableCodes.has(code)) ||
    status === 429 ||
    status >= 500
  ) {
    return { ok: false, retryable: true, reason, detail }
  }
  if (status === 401) {
    return { ok: false, retryable: false, reason, detail, channelBroken: true }
  }
  return { ok: false, retryable: false, reason, detail }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

export const whatsappCloud: ChannelAdapter = {
  kind: 'whatsapp_cloud',
  medium: 'whatsapp',
  messagesName: 'WhatsApp messages',
  label: 'WhatsApp',
  recipientTrait: 'phone',
  idempotent: false,
  configFields: [
    {
      key: 'phone_number_id',
      label: 'Phone number ID',
      type: 'text',
      required: true,
      help: 'Meta App Dashboard → WhatsApp → API Setup, under the sending number. Not the phone number itself.',
    },
    {
      key: 'access_token',
      label: 'Access token',
      type: 'secret',
      required: true,
      help: 'A system user token from Meta Business Settings with whatsapp_business_messaging. The temporary token on API Setup expires in a day.',
    },
  ],
  messageFields: [
    {
      key: 'template_name',
      label: 'Template name',
      type: 'text',
      required: true,
      help: 'The name of a template Meta approved, as WhatsApp Manager shows it (for example order_shipped).',
    },
    {
      key: 'language',
      label: 'Language',
      type: 'text',
      required: true,
      help: 'The template language code, for example en_US or en.',
    },
    {
      key: 'body_params',
      label: 'Body parameters',
      type: 'list',
      required: false,
      help: 'One line per variable of the template body, in order: the first line fills {{1}}, the second {{2}}. Leave empty for a template with none.',
      templated: 'text',
    },
  ],

  async verify(raw) {
    const config = readConfig(raw)
    if (!/^\d+$/.test(config.phoneNumberId)) {
      return {
        ok: false,
        reason:
          'The phone number ID is the number Meta shows under API Setup, digits only. It is not the phone number.',
      }
    }
    if (config.accessToken === '') {
      return { ok: false, reason: 'Paste the access token.' }
    }
    const answer = await call(
      `${graphBase}/${config.phoneNumberId}`,
      config.accessToken,
      { method: 'GET' },
    )
    if (answer.kind === 'timeout') return { ok: false, reason: timeoutSentence }
    if (answer.kind === 'network') {
      return { ok: false, reason: networkSentence(answer.message) }
    }
    if (answer.status < 200 || answer.status >= 300) {
      return {
        ok: false,
        reason: metaSentence(answer.status, metaError(answer.json)),
      }
    }
    return { ok: true }
  },

  async send({ config: raw, to, message }) {
    const config = readConfig(raw)
    const phone = to === null ? null : normalisePhone(to)
    if (phone === null) {
      return {
        ok: false,
        retryable: false,
        reason: 'invalid_address',
        detail: `"${to ?? ''}" is not a phone number with country code (${phoneDigits.min} to ${phoneDigits.max} digits).`,
      }
    }
    const params = stringList(message.body_params)
    const answer = await call(
      `${graphBase}/${config.phoneNumberId}/messages`,
      config.accessToken,
      {
        method: 'POST',
        body: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone,
          type: 'template',
          template: {
            name:
              typeof message.template_name === 'string'
                ? message.template_name.trim()
                : '',
            language: {
              code:
                typeof message.language === 'string'
                  ? message.language.trim()
                  : '',
            },
            // A template with no variables (hello_world) takes no components.
            ...(params.length > 0
              ? {
                  components: [
                    {
                      type: 'body',
                      parameters: params.map((text) => ({
                        type: 'text',
                        text,
                      })),
                    },
                  ],
                }
              : {}),
          },
        },
      },
    )
    return resultOf(answer)
  },
}

registerChannel(whatsappCloud)
