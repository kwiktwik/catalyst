import { equalBytes } from '../crypto'
import { limits } from '../limits'
import {
  emailContent,
  emailMessageFields,
  invalidAddress,
  isEmailAddress,
  normaliseEmail,
  parseSender,
  senderProblem,
} from './email'
import { registerChannel } from './registry'
import type {
  CallbackInput,
  CallbackResult,
  ChannelAdapter,
  ChannelUpdate,
  SendResult,
} from './types'

/**
 * Kind `email_cloudflare`: sends an email through Cloudflare Email Service with
 * the customer's own account and API token, from their own sending domain. It
 * has no idempotency key, so a send with an unknown outcome is never repeated.
 * Its reports go to a queue in the customer's account; a small Worker there
 * posts them to the callback URL. What the customer needs, that Worker and the
 * result table: docs/CHANNELS.md.
 */

const apiBase = 'https://api.cloudflare.com/client/v4'
const reasonChars = 500
const secretChars = 32

/**
 * Shorter than the wait of `dispatch`, which ends in a retry: a request that
 * got no answer may have been sent, and this kind must be the one to say so.
 */
const timeoutMs = limits.sendTimeoutMs - 1000

/** Posts a batch of the queue as it is. On one line, because a step is one paragraph. */
const forwarder =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: it is the code of another Worker
  'export default { async queue(batch, env) { const answer = await fetch(env.CALLBACK_URL, { method: "POST", headers: { Authorization: `Bearer ${env.CALLBACK_SECRET}`, "Content-Type": "application/json" }, body: JSON.stringify(batch.messages.map((message) => message.body)) }); if (!answer.ok) throw new Error(`Catalyst answered ${answer.status}`); } };'

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readConfig(config: Json) {
  return {
    accountId: text(config.account_id),
    apiToken: text(config.api_token),
    from: text(config.from),
    replyTo: text(config.reply_to),
    callbackSecret: text(config.callback_secret),
  }
}

type Answer =
  | { kind: 'status'; status: number; json: Json | null }
  | { kind: 'none'; sentence: string }

async function call(
  { accountId, apiToken }: ReturnType<typeof readConfig>,
  path: string,
  body?: Json,
): Promise<Answer> {
  try {
    const response = await fetch(
      `${apiBase}/accounts/${accountId}/email/sending/${path}`,
      {
        method: body ? 'POST' : 'GET',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'User-Agent': 'Catalyst/1',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body && JSON.stringify(body),
      },
    )
    const json = record(await response.json().catch(() => null))
    return { kind: 'status', status: response.status, json }
  } catch (error) {
    const { name, message } =
      error instanceof Error ? error : new Error('unknown error')
    return {
      kind: 'none',
      sentence:
        name === 'TimeoutError' || name === 'AbortError'
          ? `Cloudflare did not answer within ${timeoutMs / 1000} seconds.`
          : `Cloudflare could not be reached (${message}).`,
    }
  }
}

/** Its messages are names, like `email.sending.error.throttled`; the prefix is on every one of Email Service. */
const errorPrefix = 'email.sending.error.'

const suppressed =
  "This address is on Cloudflare's suppression list, so the email was not sent. An earlier email bounced or was marked as spam, or somebody added it. Look it up at Cloudflare under Email Sending → Suppressions."

const sentences: Record<string, string> = {
  invalid_request_schema: 'Cloudflare could not read the email.',
  throttled:
    'Cloudflare takes no more emails now: the rate limit or the daily limit of the account is reached.',
  'authentication.unauthorized': 'Cloudflare does not accept the API token.',
  'authentication.bad_token_type': 'Cloudflare does not accept the API token.',
  'authentication.forbidden':
    'The API token may not send emails. It needs the permission Email Sending: Edit on this account.',
  'authentication.not_entitled':
    'This Cloudflare account cannot use Email Sending.',
  'email.too_big': 'The email is larger than Cloudflare takes.',
  'email.invalid': 'Cloudflare refused the content of the email.',
  'email.sending_disabled':
    'Email Sending is switched off for this domain or account at Cloudflare.',
  'email.sender_not_configured':
    'The domain of the From address is not set up for Email Sending at Cloudflare.',
  'email.recipient_suppressed': suppressed,
  'email.sending_not_ready':
    'Cloudflare is still setting up Email Sending for this domain.',
  'email.account_suspended':
    'Cloudflare paused Email Sending for this account.',
  'email.recipient_plan_restricted':
    'On the Workers Free plan Cloudflare sends only to addresses verified in the account.',
}

/** The first error of `{ errors: [{ code, message }] }`: Email Service's own name for it, and words for a person. */
function errorOf(status: number, json: Json | null) {
  const errors = Array.isArray(json?.errors) ? json.errors : []
  const message = text(record(errors[0])?.message)
  const name = message.startsWith(errorPrefix)
    ? message.slice(errorPrefix.length)
    : null
  return {
    name,
    reason:
      (name !== null && Object.hasOwn(sentences, name)
        ? sentences[name]
        : undefined) ??
      `Cloudflare answered ${status}${message ? `: ${message}` : ''}`.slice(
        0,
        reasonChars,
      ),
    detail: message.slice(0, reasonChars) || undefined,
  }
}

/** Two spellings of one id: the answer to a send has it in angle brackets, a report may not. */
function messageId(value: unknown): string {
  return text(value).replace(/^<|>$/g, '')
}

const listed = (value: unknown) => Array.isArray(value) && value.length > 0

/** Without an idempotency key a second request could send the email twice, so there is none. */
function unknownOutcome(detail: string): SendResult {
  return {
    ok: false,
    retryable: false,
    noAnswer: true,
    reason: 'outcome_unknown',
    detail,
  }
}

/** The table in docs/CHANNELS.md, kind `email_cloudflare`. */
function resultOf(answer: Answer): SendResult {
  if (answer.kind === 'none') {
    return unknownOutcome(`${answer.sentence} The email may have gone out.`)
  }
  const { status, json } = answer
  if (status >= 200 && status < 300) {
    // The answer has the outcome per address, and a request has one.
    const result = record(json?.result)
    if (listed(result?.permanent_bounces)) {
      return {
        ok: false,
        retryable: false,
        bounced: true,
        reason: 'bounced',
        detail: 'Cloudflare reported a permanent bounce.',
      }
    }
    if (listed(result?.suppressed_recipients)) {
      return { ok: false, retryable: false, reason: suppressed }
    }
    return {
      ok: true,
      providerMessageId: messageId(result?.message_id) || null,
    }
  }
  const { name, reason, detail } = errorOf(status, json)
  // Its own errors come with "no email was sent". Any other 5xx is a gateway that may not know.
  if (status >= 500 && name === null) {
    return unknownOutcome(`${reason}. The email may have gone out.`)
  }
  if (
    status === 429 ||
    status >= 500 ||
    (status === 409 && name === 'email.sending_not_ready')
  ) {
    return { ok: false, retryable: true, reason, detail }
  }
  // Every 403 is about the token, the account or the From domain, but one: it is about who gets the email.
  if (
    status === 401 ||
    (status === 403 && name !== 'email.recipient_plan_restricted')
  ) {
    return { ok: false, retryable: false, reason, detail, channelBroken: true }
  }
  return { ok: false, retryable: false, reason, detail }
}

/** One event of the queue: https://developers.cloudflare.com/email-service/reference/event-subscriptions/ */
function updateOf(event: Json | null): ChannelUpdate | null {
  const payload = record(event?.payload)
  const providerMessageId = messageId(payload?.messageId)
  if (providerMessageId === '') return null
  const words = (part: unknown, otherwise: string) =>
    (text(record(part)?.reason) || otherwise).slice(0, reasonChars)
  const base = {
    type: 'receipt' as const,
    providerMessageId,
    at: Date.parse(text(record(event?.metadata)?.eventTimestamp)),
  }
  switch (event?.type) {
    case 'cf.email.sending.message.delivered':
      return { ...base, status: 'delivered' }
    case 'cf.email.sending.message.complained':
      return { ...base, status: 'complained' }
    // It goes on trying.
    case 'cf.email.sending.message.deferred':
      return {
        ...base,
        status: 'bounced',
        reason: words(payload?.bounce, 'The email was not taken yet.'),
        temporary: true,
      }
    case 'cf.email.sending.message.bounced': {
      const reason = words(payload?.bounce, 'The email could not be delivered.')
      // `soft`: every try of a temporary failure is used up. This email is lost, the address is not.
      return record(payload?.bounce)?.type === 'hard'
        ? { ...base, status: 'bounced', reason }
        : { ...base, status: 'failed', reason }
    }
    case 'cf.email.sending.message.failed':
      return {
        ...base,
        status: 'failed',
        reason: `Cloudflare could not deliver the email (${words(payload?.failure, 'no reason given')}).`,
      }
    // Not a bounce: that list also holds addresses for a day, and ones a person added.
    case 'cf.email.sending.message.rejected': {
      const { reason, party } = record(payload?.rejection) ?? {}
      return {
        ...base,
        status: 'failed',
        reason:
          reason === 'suppressed' && party !== 'sender'
            ? suppressed
            : `Cloudflare did not send the email (${words(payload?.rejection, 'no reason given')}).`,
      }
    }
    default:
      return null
  }
}

const bytes = (value: string) => new TextEncoder().encode(value)

async function receiveEvents({
  method,
  headers,
  body,
  config,
}: CallbackInput): Promise<CallbackResult> {
  const { callbackSecret } = readConfig(config)
  const given = headers.get('authorization') ?? ''
  if (
    method !== 'POST' ||
    callbackSecret === '' ||
    !equalBytes(bytes(given), bytes(`Bearer ${callbackSecret}`))
  ) {
    return { status: 403, updates: [] }
  }
  let events: unknown
  try {
    events = JSON.parse(body)
  } catch {
    events = null
  }
  if (!Array.isArray(events)) return { status: 400, updates: [] }
  return {
    status: 200,
    updates: events.flatMap((event) => updateOf(record(event)) ?? []),
  }
}

export const emailCloudflare: ChannelAdapter = {
  kind: 'email_cloudflare',
  medium: 'email',
  messagesName: 'emails',
  label: 'Cloudflare Email',
  recipientTrait: 'email',
  idempotent: false,
  setup: [
    {
      need: 'Emails that Cloudflare allows',
      where:
        'Its terms allow transactional emails only: ones that answer something the person did, like an order or a sign-up. For newsletters and offers use another email kind.',
      url: 'https://developers.cloudflare.com/email-service/reference/faq/',
    },
    {
      need: 'A sending domain',
      where:
        'Cloudflare dashboard → Compute → Email Service → Email Sending, then add your domain. To send to any address the account needs the Workers Paid plan.',
      url: 'https://dash.cloudflare.com/?to=/:account/email-service/sending',
    },
    {
      need: 'The account ID',
      where:
        'Cloudflare dashboard → Workers & Pages → Account Details → Account ID.',
      url: 'https://dash.cloudflare.com/?to=/:account/workers-and-pages',
    },
    {
      need: 'An API token',
      where:
        'Cloudflare dashboard → Manage account → Settings → Account API tokens → Create token, with one permission: Email Sending, Edit.',
      url: 'https://dash.cloudflare.com/?to=/:account/settings/api-tokens',
    },
    {
      need: 'A queue and a small Worker, if you want delivery updates, bounces and spam complaints',
      where:
        'Cloudflare writes its reports to a queue in your account and calls no URL. Connect first, then open Delivery updates on the channel: it has the steps and the code.',
    },
  ],
  configFields: [
    {
      key: 'account_id',
      label: 'Account ID',
      type: 'text',
      required: true,
      help: '32 letters and digits, of the Cloudflare account with the sending domain.',
    },
    {
      key: 'api_token',
      label: 'API token',
      type: 'secret',
      required: true,
      help: 'With the permission Email Sending: Edit, on that account.',
    },
    {
      key: 'from',
      label: 'From',
      type: 'text',
      required: true,
      help: 'Name <address@your-domain>, on a sending domain of Email Service.',
    },
    {
      key: 'reply_to',
      label: 'Reply-to',
      type: 'text',
      required: false,
      help: 'Where replies go, if not to the From address.',
    },
    {
      key: 'callback_secret',
      label: 'Delivery updates secret',
      type: 'secret',
      required: false,
      help: `A random text of your own, at least ${secretChars} characters, the same as in the Worker that sends the reports here (Delivery updates on this channel). With it, Catalyst accepts them, and stops sending to addresses that bounce or complain.`,
    },
  ],
  messageFields: emailMessageFields,

  async verify(raw) {
    const config = readConfig(raw)
    if (!/^[0-9a-f]{32}$/i.test(config.accountId)) {
      return {
        ok: false,
        reason:
          'That is not an account ID of Cloudflare. It has 32 characters, digits and the letters a to f.',
      }
    }
    if (config.apiToken === '') {
      return { ok: false, reason: 'Paste the Cloudflare API token.' }
    }
    const problem = senderProblem(config.from, config.replyTo)
    if (problem) return { ok: false, reason: problem }
    if (
      config.callbackSecret !== '' &&
      !new RegExp(`^[!-~]{${secretChars},}$`).test(config.callbackSecret)
    ) {
      return {
        ok: false,
        reason: `The Delivery updates secret needs at least ${secretChars} characters: letters, digits and signs, no spaces.`,
      }
    }
    // The cheapest call that needs the account, the token and its permission.
    const answer = await call(config, 'limits')
    if (answer.kind === 'none') return { ok: false, reason: answer.sentence }
    if (answer.status >= 200 && answer.status < 300) return { ok: true }
    return { ok: false, reason: errorOf(answer.status, answer.json).reason }
  },

  async send({ config: raw, to, message, unsubscribeUrl }) {
    const config = readConfig(raw)
    const address = to?.trim() ?? ''
    if (!isEmailAddress(address)) return invalidAddress(address)
    const sender = parseSender(config.from)
    return resultOf(
      await call(config, 'send', {
        from: sender?.name ? sender : (sender?.address ?? config.from),
        to: [address],
        ...emailContent({ message, unsubscribeUrl }),
        ...(config.replyTo === '' ? {} : { reply_to: config.replyTo }),
      }),
    )
  },

  normaliseAddress: normaliseEmail,

  callback: {
    does: 'Shows on Messages whether each email was delivered or bounced. Nothing more goes to an address that bounced for good, or whose owner marked an email as spam.',
    reportsRead: false,
    usesToken: false,
    steps: [
      `Make up a secret of at least ${secretChars} random characters, save it in this channel as the Delivery updates secret, and keep it for step 3.`,
      `In the Cloudflare account of this channel, create a Worker with this code: ${forwarder}`,
      'Give the Worker two variables: CALLBACK_URL, the callback URL below, and CALLBACK_SECRET, of the type Secret, the one of step 1.',
      'Create a queue, and add the Worker as its consumer, with 100 retries and a retry delay of 300 seconds. Then no report is lost while Catalyst cannot be reached.',
      'On the queue, open Subscriptions → Subscribe to events. Choose Email Sending, the domain of your From address, and all of its events.',
    ],
    ifSilent:
      'If an email is delivered and nothing arrives here, open the logs of the Worker at Cloudflare. "Catalyst answered 403" means that its secret is not the one in this channel. No log at all means that the queue has no subscription for the domain of the From address, or that the Worker is not its consumer.',
    missing(config) {
      return readConfig(config).callbackSecret === ''
        ? 'Add the Delivery updates secret to this channel. Without it Catalyst cannot tell that a report is from your account, and refuses it.'
        : null
    },
    receive: receiveEvents,
  },
}

registerChannel(emailCloudflare)
