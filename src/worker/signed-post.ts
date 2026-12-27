import { hmacSha256Hex } from './crypto'
import { limits } from './limits'

/**
 * A signed POST to a URL of the customer's own server: a message on a webhook
 * channel (`channels/webhook.ts`) and a message event (`pipeline/message-events.ts`).
 * The server checks both the same way (docs/CHANNELS.md, "Verify the signature").
 */

export const minSecretLength = 16
const detailChars = 500

export type SignedTarget = { url: string; secret: string }

function isIpLiteral(hostname: string): boolean {
  // The URL parser writes every IPv4 form (decimal, hex, short) as a.b.c.d,
  // and IPv6 in brackets.
  return hostname.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
}

/** Why this URL may not be used, or `null` when it may. */
export function urlProblem(raw: string): string | null {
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

export type Answer =
  | { kind: 'status'; status: number; body: string }
  | { kind: 'timeout' }
  | { kind: 'network'; message: string }

/** One signed POST, with the send timeout and no redirects followed. */
export async function signedPost(
  target: SignedTarget,
  idempotencyKey: string,
  payload: unknown,
): Promise<Answer> {
  const body = JSON.stringify(payload)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = await hmacSha256Hex(target.secret, `${timestamp}.${body}`)
  try {
    const response = await fetch(target.url, {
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

export const timeoutSentence = `The webhook did not answer within ${limits.sendTimeoutMs / 1000} seconds.`

export function networkSentence(message: string): string {
  return `The webhook could not be reached (${message}).`
}

/** Why the URL and the secret cannot be saved, or `null`: the rules above, then a signed ping that must answer 2xx. */
export async function connectProblem(
  target: SignedTarget,
): Promise<string | null> {
  const problem = urlProblem(target.url)
  if (problem) return problem
  if (target.secret.length < minSecretLength) {
    return `Use a signing secret of at least ${minSecretLength} characters.`
  }
  const answer = await signedPost(target, `ping_${crypto.randomUUID()}`, {
    type: 'ping',
  })
  if (answer.kind === 'timeout') return timeoutSentence
  if (answer.kind === 'network') return networkSentence(answer.message)
  if (answer.status < 200 || answer.status >= 300) {
    return `The webhook answered ${answer.status} to the signed ping. It must answer 2xx.`
  }
  return null
}
