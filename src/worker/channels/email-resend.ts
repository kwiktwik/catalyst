import { limits } from '../limits'
import { receiveReports, signingKey } from './email-resend-callback'
import { registerChannel } from './registry'
import type { ChannelAdapter, SendResult } from './types'

/**
 * Kind `email_resend`: sends an email through Resend with the customer's own
 * API key, from their own verified domain. With the optional signing secret it
 * also reads Resend's reports: delivered, bounced, marked as spam.
 * What the customer needs and the result table: docs/CHANNELS.md.
 */

const resendBase = 'https://api.resend.com'
const detailChars = 500

type ResendConfig = {
  apiKey: string
  from: string
  replyTo: string
  signingSecret: string
}

function readConfig(config: Record<string, unknown>): ResendConfig {
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim() : ''
  return {
    apiKey: text(config.api_key),
    from: text(config.from),
    replyTo: text(config.reply_to),
    signingSecret: text(config.signing_secret),
  }
}

const addressPattern = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/

/** `true` for a value shaped like one email address. */
export function isEmailAddress(value: string): boolean {
  return addressPattern.test(value)
}

/** `address@domain` or `Name <address@domain>`. */
function isSender(value: string): boolean {
  if (isEmailAddress(value)) return true
  const match = /^[^<>]+<([^<>]+)>$/.exec(value)
  return match?.[1] !== undefined && isEmailAddress(match[1].trim())
}

type Answer =
  | { kind: 'status'; status: number; json: unknown; text: string }
  | { kind: 'timeout' }
  | { kind: 'network'; message: string }

async function call(
  path: string,
  apiKey: string,
  init: { method: 'GET' | 'POST'; body?: unknown; idempotencyKey?: string },
): Promise<Answer> {
  try {
    const response = await fetch(`${resendBase}${path}`, {
      method: init.method,
      signal: AbortSignal.timeout(limits.sendTimeoutMs),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'User-Agent': 'Catalyst/1',
        ...(init.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
        ...(init.idempotencyKey
          ? { 'Idempotency-Key': init.idempotencyKey }
          : {}),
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

/** Resend's error body: `{ statusCode, name, message }`. */
function resendError(json: unknown): { name: string; message: string } {
  const body = record(json)
  return {
    name: typeof body?.name === 'string' ? body.name : '',
    message:
      typeof body?.message === 'string' && body.message.trim() !== ''
        ? body.message.trim()
        : '',
  }
}

function resendSentence(status: number, message: string): string {
  return message || `Resend answered ${status}.`
}

const timeoutSentence = `Resend did not answer within ${limits.sendTimeoutMs / 1000} seconds.`

function networkSentence(message: string): string {
  return `Resend could not be reached (${message}).`
}

/** 403 names that mean the key itself no longer works (403 `validation_error` is about one message or the domain). */
const brokenKeyNames = new Set([
  'restricted_api_key', // the key is not active
  'suspended_api_key',
  'invalid_api_key',
  'invalid_permission',
])

/** The table in docs/CHANNELS.md, kind `email_resend`. */
export function resultOf(answer: Answer): SendResult {
  if (answer.kind === 'timeout') {
    return {
      ok: false,
      retryable: true,
      noAnswer: true,
      reason: timeoutSentence,
    }
  }
  if (answer.kind === 'network') {
    return {
      ok: false,
      retryable: true,
      noAnswer: true,
      reason: networkSentence(answer.message),
    }
  }
  const { status, json, text } = answer
  if (status >= 200 && status < 300) {
    const id = record(json)?.id
    return { ok: true, providerMessageId: typeof id === 'string' ? id : null }
  }
  const error = resendError(json)
  const reason = resendSentence(status, error.message)
  const detail = error.name || text.slice(0, detailChars) || undefined
  // Another request with this delivery id is still in flight at Resend; the
  // retry carries the same Idempotency-Key, so it cannot send twice.
  if (
    status === 429 ||
    status >= 500 ||
    (status === 409 && error.name === 'concurrent_idempotent_requests')
  ) {
    // Still in flight, or a gateway in front of Resend got no answer either.
    const silent = status === 409 || status === 502 || status === 504
    return {
      ok: false,
      retryable: true,
      reason,
      detail,
      ...(silent ? { noAnswer: true as const } : {}),
    }
  }
  if (status === 401 || (status === 403 && brokenKeyNames.has(error.name))) {
    return { ok: false, retryable: false, reason, detail, channelBroken: true }
  }
  return { ok: false, retryable: false, reason, detail }
}

/**
 * The unsubscribe footer on the HTML and the text. None when the rule's own
 * HTML already shows the link (`{{ unsubscribe_url }}`, rendered by now).
 */
function withFooter(
  html: string,
  text: string,
  url: string,
): { html: string; text: string } {
  if (html.includes(url)) return { html, text }
  const line = `<p style="margin:24px 0 0;font-size:12px;color:#6b6b6b">Don't want these emails? <a href="${url}" style="color:#6b6b6b">Unsubscribe</a></p>`
  const bodyEnd = html.toLowerCase().lastIndexOf('</body>')
  return {
    html:
      bodyEnd === -1
        ? `${html}\n${line}`
        : `${html.slice(0, bodyEnd)}${line}\n${html.slice(bodyEnd)}`,
    // An empty text stays empty: Resend then writes it from the HTML, footer included.
    text:
      text.trim() === '' || text.includes(url)
        ? text
        : `${text}\n\nDon't want these emails? Unsubscribe: ${url}`,
  }
}

export const emailResend: ChannelAdapter = {
  kind: 'email_resend',
  medium: 'email',
  messagesName: 'emails',
  label: 'Email',
  recipientTrait: 'email',
  idempotent: true,
  setup: [
    {
      need: 'A domain verified in Resend',
      where:
        'Resend → Domains → Add domain, then add the DNS records it shows at your DNS provider. Emails go out from an address on this domain.',
      url: 'https://resend.com/domains',
    },
    {
      need: 'An API key',
      where: 'Resend → API Keys → Create. Sending access is enough.',
      url: 'https://resend.com/api-keys',
    },
    {
      need: 'The signing secret, if you want delivery updates, bounces and spam complaints',
      where:
        'Resend shows it once you have added the callback URL of this channel there. So connect first, then open Delivery updates on the channel.',
    },
  ],
  configFields: [
    {
      key: 'api_key',
      label: 'Resend API key',
      type: 'secret',
      required: true,
      help: 'resend.com → API Keys. A key with "Sending access" is enough.',
    },
    {
      key: 'from',
      label: 'From',
      type: 'text',
      required: true,
      help: 'Name <address@your-domain>, on a domain verified in Resend → Domains.',
    },
    {
      key: 'reply_to',
      label: 'Reply-to',
      type: 'text',
      required: false,
      help: 'Where replies go, if not to the From address.',
    },
    {
      key: 'signing_secret',
      label: 'Signing secret',
      type: 'secret',
      required: false,
      help: "Starts with whsec_. Resend shows it after you added the callback URL (Delivery updates on this channel). With it, Catalyst accepts Resend's reports, and stops sending to addresses that bounce or complain.",
    },
  ],
  messageFields: [
    {
      key: 'subject',
      label: 'Subject',
      type: 'text',
      required: true,
      templated: 'text',
    },
    {
      key: 'html',
      label: 'HTML body',
      type: 'textarea',
      required: true,
      help: 'Values from the event are HTML-escaped.',
      templated: 'html',
    },
    {
      key: 'text',
      label: 'Plain text body',
      type: 'textarea',
      required: false,
      help: 'Shown by mail apps that do not show HTML.',
      templated: 'text',
    },
  ],

  async verify(raw) {
    const config = readConfig(raw)
    if (config.apiKey === '') {
      return { ok: false, reason: 'Paste the Resend API key.' }
    }
    if (!isSender(config.from)) {
      return {
        ok: false,
        reason:
          'Write From as Name <address@your-domain> or address@your-domain.',
      }
    }
    if (config.replyTo !== '' && !isEmailAddress(config.replyTo)) {
      return { ok: false, reason: 'Reply-to must be one email address.' }
    }
    if (config.signingSecret !== '' && !signingKey(config.signingSecret)) {
      return {
        ok: false,
        reason:
          'That is not a signing secret of Resend. Copy the whole value, it starts with whsec_.',
      }
    }
    const answer = await call('/domains', config.apiKey, { method: 'GET' })
    if (answer.kind === 'timeout') return { ok: false, reason: timeoutSentence }
    if (answer.kind === 'network') {
      return { ok: false, reason: networkSentence(answer.message) }
    }
    if (answer.status >= 200 && answer.status < 300) return { ok: true }
    const error = resendError(answer.json)
    // A key with sending access only is valid; it may not list domains.
    if (answer.status === 401 && error.name === 'restricted_api_key') {
      return { ok: true }
    }
    return { ok: false, reason: resendSentence(answer.status, error.message) }
  },

  async send({ deliveryId, config: raw, to, message, unsubscribeUrl }) {
    const config = readConfig(raw)
    const address = to?.trim() ?? ''
    if (!isEmailAddress(address)) {
      return {
        ok: false,
        retryable: false,
        reason: 'invalid_address',
        detail: `"${address}" is not an email address.`,
      }
    }
    const text = (value: unknown) => (typeof value === 'string' ? value : '')
    const written = { html: text(message.html), text: text(message.text) }
    const content = unsubscribeUrl
      ? withFooter(written.html, written.text, unsubscribeUrl)
      : written
    const body: Record<string, unknown> = {
      from: config.from,
      to: [address],
      subject: text(message.subject),
      html: content.html,
    }
    if (content.text.trim() !== '') body.text = content.text
    if (unsubscribeUrl) {
      // RFC 8058: the mail app's own Unsubscribe button posts to the link.
      body.headers = {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      }
    }
    if (config.replyTo !== '') body.reply_to = config.replyTo
    const answer = await call('/emails', config.apiKey, {
      method: 'POST',
      body,
      idempotencyKey: deliveryId,
    })
    return resultOf(answer)
  },

  normaliseAddress(raw) {
    const address = raw.trim().toLowerCase()
    return isEmailAddress(address) ? address : null
  },

  callback: {
    does: 'Shows on Messages whether each email was delivered or bounced. Nothing more goes to an address that bounced for good, or whose owner marked an email as spam.',
    reportsRead: false,
    usesToken: false,
    steps: [
      'Open resend.com → Webhooks and add the callback URL below.',
      'Choose the events email.delivered, email.bounced, email.complained and email.suppressed. Others are ignored.',
      'Copy the signing secret Resend then shows, paste it in this channel as the Signing secret, and save.',
    ],
    ifSilent:
      'If an email is delivered and nothing arrives here, open the callback URL under Webhooks at Resend: it lists every attempt. Refused ones mean that the signing secret in this channel is another one.',
    missing(config) {
      return readConfig(config).signingSecret === ''
        ? 'Add the Signing secret to this channel, after the steps below. Without it Catalyst cannot tell that a report is from Resend, and refuses it.'
        : null
    },
    receive: receiveReports,
  },
}

registerChannel(emailResend)
