import { hmacSha256Hex } from '../crypto'
import { limits } from '../limits'
import { registerChannel } from './registry'
import type { ChannelAdapter, SendResult } from './types'

/**
 * Kind `webhook`: POSTs each message as signed JSON to the customer's own URL.
 * The worked example in docs/CHANNELS.md.
 */

const minSecretLength = 16
const detailChars = 500

type WebhookConfig = { url: string; secret: string }

function readConfig(config: Record<string, unknown>): WebhookConfig {
  return {
    url: typeof config.url === 'string' ? config.url : '',
    secret: typeof config.secret === 'string' ? config.secret : '',
  }
}

function isIpLiteral(hostname: string): boolean {
  // The URL parser writes every IPv4 form (decimal, hex, short) as a.b.c.d,
  // and IPv6 in brackets.
  return hostname.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
}

/** Why this URL may not be used, or `null` when it may. */
function urlProblem(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'The URL is not a valid address. Use a full https:// URL.'
  }
  if (url.protocol !== 'https:') {
    return 'The URL must start with https://.'
  }
  const host = url.hostname.toLowerCase()
  if (isIpLiteral(host)) {
    return 'The URL must use a host name, not an IP address.'
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'The URL cannot point to localhost.'
  }
  return null
}

type Answer =
  | { kind: 'status'; status: number; body: string }
  | { kind: 'timeout' }
  | { kind: 'network'; message: string }

/** One signed POST, with the send timeout and no redirects followed. */
async function post(
  config: WebhookConfig,
  idempotencyKey: string,
  payload: unknown,
): Promise<Answer> {
  const body = JSON.stringify(payload)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = await hmacSha256Hex(config.secret, `${timestamp}.${body}`)
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(limits.sendTimeoutMs),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Catalyst-Webhook/1',
        'Idempotency-Key': idempotencyKey,
        'X-Catalyst-Timestamp': timestamp,
        'X-Catalyst-Signature': `sha256=${signature}`,
      },
      body,
    })
    const text = await response.text().catch(() => '')
    return {
      kind: 'status',
      status: response.status,
      body: text.slice(0, detailChars),
    }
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

const timeoutSentence = `The webhook did not answer within ${limits.sendTimeoutMs / 1000} seconds.`

function networkSentence(message: string): string {
  return `The webhook could not be reached (${message}).`
}

/** Status codes that mean every later message will fail too: the URL is gone or rejects the secret. */
const brokenStatuses = new Set([401, 403, 404, 410])

/** PRD section 7: 2xx sent; 408, 429, 5xx, timeout and network error retryable; any other status failed. */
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
  const { status, body } = answer
  if (status >= 200 && status < 300) {
    return { ok: true, providerMessageId: null }
  }
  const detail = body.length > 0 ? body : undefined
  if (status === 408 || status === 429 || status >= 500) {
    return {
      ok: false,
      retryable: true,
      reason: `The webhook answered ${status}; Catalyst will try again.`,
      detail,
    }
  }
  if (status >= 300 && status < 400) {
    return {
      ok: false,
      retryable: false,
      reason: `The webhook answered ${status}, a redirect; Catalyst does not follow redirects. Use the final URL.`,
      detail,
    }
  }
  if (brokenStatuses.has(status)) {
    return {
      ok: false,
      retryable: false,
      reason: `The webhook answered ${status}: the URL is gone or refuses the signing secret. Check both and reconnect.`,
      detail,
      channelBroken: true,
    }
  }
  return {
    ok: false,
    retryable: false,
    reason: `The webhook answered ${status}.`,
    detail,
  }
}

export const webhook: ChannelAdapter = {
  kind: 'webhook',
  medium: 'webhook',
  label: 'Webhook',
  recipientTrait: null,
  idempotent: true,
  setup: [
    {
      need: 'An https:// address on your server',
      where:
        'A route of yours that takes a POST with JSON and answers 2xx within 10 seconds. When you connect, Catalyst sends it a signed ping.',
    },
    {
      need: 'A signing secret',
      where: `Make one up, at least ${minSecretLength} random characters, and keep the same value on your server. With it your server can check that a request is from Catalyst.`,
    },
  ],
  configFields: [
    {
      key: 'url',
      label: 'URL',
      type: 'text',
      required: true,
      help: 'An https:// address on your server. Catalyst POSTs a signed { "type": "ping" } to it when you save.',
    },
    {
      key: 'secret',
      label: 'Signing secret',
      type: 'secret',
      required: true,
      help: `At least ${minSecretLength} characters. Catalyst signs every request with it; check the X-Catalyst-Signature header on your server.`,
    },
  ],
  messageFields: [
    {
      key: 'text',
      label: 'Text',
      type: 'textarea',
      required: false,
      help: 'Sent as "text" next to the event and the user.',
      templated: 'text',
    },
  ],

  async verify(raw) {
    const config = readConfig(raw)
    const problem = urlProblem(config.url)
    if (problem) return { ok: false, reason: problem }
    if (config.secret.length < minSecretLength) {
      return {
        ok: false,
        reason: `Use a signing secret of at least ${minSecretLength} characters.`,
      }
    }
    const answer = await post(config, `ping_${crypto.randomUUID()}`, {
      type: 'ping',
    })
    if (answer.kind === 'timeout') return { ok: false, reason: timeoutSentence }
    if (answer.kind === 'network') {
      return { ok: false, reason: networkSentence(answer.message) }
    }
    if (answer.status < 200 || answer.status >= 300) {
      return {
        ok: false,
        reason: `The webhook answered ${answer.status} to the signed ping. It must answer 2xx.`,
      }
    }
    return { ok: true }
  },

  async send({ deliveryId, config: raw, message, context }) {
    const config = readConfig(raw)
    const problem = urlProblem(config.url)
    if (problem) {
      return {
        ok: false,
        retryable: false,
        reason: problem,
        channelBroken: true,
      }
    }
    const answer = await post(config, deliveryId, {
      delivery_id: deliveryId,
      product_id: context.product.id,
      rule: context.rule,
      event: context.event,
      user: context.user,
      text: typeof message.text === 'string' ? message.text : null,
    })
    return resultOf(answer)
  },
}

registerChannel(webhook)
