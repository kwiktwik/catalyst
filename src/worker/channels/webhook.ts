import {
  type Answer,
  connectProblem,
  minSecretLength,
  noAnswerSentence,
  type Poster,
  type SignedTarget,
  signedPost,
  urlProblem,
} from '../signed-post'
import { registerChannel } from './registry'
import type { ChannelAdapter, SendResult } from './types'

/**
 * Kind `webhook`: POSTs each message as signed JSON to the customer's own URL.
 * The worked example in docs/CHANNELS.md.
 */

const poster: Poster = {
  name: 'The webhook',
  userAgent: 'Catalyst-Webhook/1',
}

function readConfig(config: Record<string, unknown>): SignedTarget {
  return {
    url: typeof config.url === 'string' ? config.url : '',
    secret: typeof config.secret === 'string' ? config.secret : '',
  }
}

/** Status codes that mean every later message will fail too: the URL is gone or rejects the secret. */
const brokenStatuses = new Set([401, 403, 404, 410])

/** PRD section 7: 2xx sent; 408, 429, 5xx, timeout and network error retryable; any other status failed. */
export function resultOf(answer: Answer): SendResult {
  if (answer.kind !== 'status') {
    return {
      ok: false,
      retryable: true,
      noAnswer: true,
      reason: noAnswerSentence(answer, poster),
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
      // A gateway in front of it got no answer either.
      ...(status === 502 || status === 504 ? { noAnswer: true as const } : {}),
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
    const problem = await connectProblem(readConfig(raw), poster)
    return problem ? { ok: false, reason: problem } : { ok: true }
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
    const answer = await signedPost(
      config,
      deliveryId,
      {
        delivery_id: deliveryId,
        product_id: context.product.id,
        rule: context.rule,
        event: context.event,
        user: context.user,
        text: typeof message.text === 'string' ? message.text : null,
      },
      poster,
    )
    return resultOf(answer)
  },
}

registerChannel(webhook)
