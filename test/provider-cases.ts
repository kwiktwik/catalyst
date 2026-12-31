/**
 * The provider answers the WhatsApp and email mapping tests send (KWIK-1730
 * T5 and T8), and what each must map to. Plain data with no imports, so the
 * Workers tests and the docs test (node) read the same list: every row here
 * must also be a row of the result tables in docs/CHANNELS.md (T11).
 *
 * The expected values come from the issue (KWIK-1729 "Result mapping"), not
 * from the adapters. The messages are in the shape Meta's and Resend's error
 * pages show.
 */

export type MappingCase = {
  /** The test name. */
  name: string
  /** What the fake provider answers. `body` is Meta's or Resend's error JSON. */
  reply:
    | {
        status: number
        code: number | null
        name?: string
        message: string
        details?: string
      }
    | 'hang'
  retryable: boolean
  channelBroken: boolean
  /** The provider's own words the result must carry in `reason` or `detail`. */
  providerText: string | null
  /** How the answer is written in the docs table, backticks included. */
  docToken: string
}

/** One row per row of the WhatsApp table in docs/CHANNELS.md (T5). */
export const whatsappCases: MappingCase[] = [
  {
    name: 'HTTP 429',
    reply: {
      status: 429,
      code: null,
      message: 'Too many calls to this phone number.',
    },
    retryable: true,
    channelBroken: false,
    providerText: 'Too many calls to this phone number.',
    docToken: '`429`',
  },
  {
    name: 'HTTP 500',
    reply: {
      status: 500,
      code: null,
      message:
        'An unexpected error has occurred. Please retry your request later.',
    },
    retryable: true,
    channelBroken: false,
    providerText:
      'An unexpected error has occurred. Please retry your request later.',
    docToken: '`5xx`',
  },
  {
    name: 'a timeout',
    reply: 'hang',
    retryable: true,
    channelBroken: false,
    providerText: null,
    docToken: 'timeout',
  },
  {
    name: 'code 4',
    reply: {
      status: 400,
      code: 4,
      message: '(#4) Application request limit reached',
    },
    retryable: true,
    channelBroken: false,
    providerText: '(#4) Application request limit reached',
    docToken: '`4`',
  },
  {
    name: 'code 80007',
    reply: { status: 400, code: 80007, message: '(#80007) Rate limit issues' },
    retryable: true,
    channelBroken: false,
    providerText: '(#80007) Rate limit issues',
    docToken: '`80007`',
  },
  {
    name: 'code 130429',
    reply: {
      status: 400,
      code: 130429,
      message: '(#130429) Rate limit hit',
      details: 'Cloud API message throughput has been reached.',
    },
    retryable: true,
    channelBroken: false,
    providerText: '(#130429) Rate limit hit',
    docToken: '`130429`',
  },
  {
    name: 'code 131048',
    reply: {
      status: 400,
      code: 131048,
      message: '(#131048) Spam rate limit hit',
    },
    retryable: true,
    channelBroken: false,
    providerText: '(#131048) Spam rate limit hit',
    docToken: '`131048`',
  },
  {
    name: 'code 131056',
    reply: {
      status: 400,
      code: 131056,
      message:
        '(#131056) (Business Account, Consumer Account) pair rate limit hit',
    },
    retryable: true,
    channelBroken: false,
    providerText:
      '(#131056) (Business Account, Consumer Account) pair rate limit hit',
    docToken: '`131056`',
  },
  {
    name: 'code 190',
    reply: {
      status: 401,
      code: 190,
      message:
        'Error validating access token: Session has expired on Sunday, 20-Dec-26 10:00:00 PST.',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'Error validating access token: Session has expired',
    docToken: '`190`',
  },
  {
    name: 'code 131026',
    reply: {
      status: 400,
      code: 131026,
      message: '(#131026) Message undeliverable',
      details: 'Message Undeliverable.',
    },
    retryable: false,
    channelBroken: false,
    providerText: '(#131026) Message undeliverable',
    docToken: '`131026`',
  },
  {
    name: 'code 132000',
    reply: {
      status: 400,
      code: 132000,
      message:
        '(#132000) Number of parameters does not match the expected number of params',
      details:
        'body: number of localizable_params (1) does not match the expected number of params (2)',
    },
    retryable: false,
    channelBroken: false,
    providerText:
      '(#132000) Number of parameters does not match the expected number of params',
    docToken: '`132000`',
  },
  {
    name: 'code 132001',
    reply: {
      status: 404,
      code: 132001,
      message: '(#132001) Template name does not exist in the translation',
      details: 'template name (order_shippd) does not exist in en_US',
    },
    retryable: false,
    channelBroken: false,
    providerText: '(#132001) Template name does not exist in the translation',
    docToken: '`132001`',
  },
]

/** The Resend answers of T8. */
export const emailCases: MappingCase[] = [
  {
    name: '429',
    reply: {
      status: 429,
      code: null,
      name: 'rate_limit_exceeded',
      message: 'Too many requests. You can only make 2 requests per second.',
    },
    retryable: true,
    channelBroken: false,
    providerText: 'Too many requests. You can only make 2 requests per second.',
    docToken: '`429`',
  },
  {
    name: '500',
    reply: {
      status: 500,
      code: null,
      name: 'application_error',
      message: 'An unexpected error occurred.',
    },
    retryable: true,
    channelBroken: false,
    providerText: 'An unexpected error occurred.',
    docToken: '`5xx`',
  },
  {
    name: 'a timeout',
    reply: 'hang',
    retryable: true,
    channelBroken: false,
    providerText: null,
    docToken: 'timeout',
  },
  {
    name: '401',
    reply: {
      status: 401,
      code: null,
      name: 'missing_api_key',
      message: 'Missing API key in the authorization header.',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'Missing API key in the authorization header.',
    docToken: '`401`',
  },
  {
    name: '403 invalid key',
    reply: {
      status: 403,
      code: null,
      name: 'invalid_api_key',
      message: 'API key is invalid',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'API key is invalid',
    docToken: '`403',
  },
  {
    name: '422 validation error',
    reply: {
      status: 422,
      code: null,
      name: 'invalid_from_address',
      message:
        'Invalid `from` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.',
    },
    retryable: false,
    channelBroken: false,
    providerText: 'Invalid `from` field.',
    docToken: '`422`',
  },
  {
    name: 'domain not verified',
    reply: {
      status: 403,
      code: null,
      name: 'validation_error',
      message:
        'The mail.example.com domain is not verified. Please, add and verify your domain on https://resend.com/domains',
    },
    retryable: false,
    channelBroken: false,
    providerText: 'The mail.example.com domain is not verified.',
    docToken: '`403 validation_error`',
  },
]

/** One row per row of the Cloudflare table in docs/CHANNELS.md that is an error (KWIK-2553). */
export const cloudflareCases: MappingCase[] = [
  {
    name: 'throttled (the daily or the rate limit)',
    reply: { status: 429, code: 0, message: 'email.sending.error.throttled' },
    retryable: true,
    channelBroken: false,
    providerText: 'email.sending.error.throttled',
    docToken: '`429`',
  },
  {
    name: 'internal_server',
    reply: {
      status: 500,
      code: 0,
      message: 'email.sending.error.internal_server',
    },
    retryable: true,
    channelBroken: false,
    providerText: 'email.sending.error.internal_server',
    docToken: '`500 internal_server`',
  },
  {
    name: 'authentication.upstream',
    reply: {
      status: 503,
      code: 0,
      message: 'email.sending.error.authentication.upstream',
    },
    retryable: true,
    channelBroken: false,
    providerText: 'email.sending.error.authentication.upstream',
    docToken: '`503 authentication.upstream`',
  },
  {
    name: 'email.sending_not_ready',
    reply: {
      status: 409,
      code: 0,
      message: 'email.sending.error.email.sending_not_ready',
    },
    retryable: true,
    channelBroken: false,
    providerText: 'email.sending.error.email.sending_not_ready',
    docToken: '`409 email.sending_not_ready`',
  },
  {
    name: 'authentication.unauthorized',
    reply: {
      status: 401,
      code: 0,
      message: 'email.sending.error.authentication.unauthorized',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'email.sending.error.authentication.unauthorized',
    docToken: '`401`',
  },
  {
    name: 'authentication.forbidden',
    reply: {
      status: 403,
      code: 0,
      message: 'email.sending.error.authentication.forbidden',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'email.sending.error.authentication.forbidden',
    docToken: 'Any other `403`',
  },
  {
    name: 'email.sending_disabled',
    reply: {
      status: 403,
      code: 0,
      message: 'email.sending.error.email.sending_disabled',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'email.sending.error.email.sending_disabled',
    docToken: 'Any other `403`',
  },
  {
    name: 'email.sender_not_configured',
    reply: {
      status: 403,
      code: 0,
      message: 'email.sending.error.email.sender_not_configured',
    },
    retryable: false,
    channelBroken: true,
    providerText: 'email.sending.error.email.sender_not_configured',
    docToken: 'Any other `403`',
  },
  {
    name: 'email.recipient_plan_restricted',
    reply: {
      status: 403,
      code: 0,
      message: 'email.sending.error.email.recipient_plan_restricted',
    },
    retryable: false,
    channelBroken: false,
    providerText: 'email.sending.error.email.recipient_plan_restricted',
    docToken: '`403 email.recipient_plan_restricted`',
  },
  {
    name: 'email.recipient_suppressed',
    reply: {
      status: 400,
      code: 0,
      message: 'email.sending.error.email.recipient_suppressed',
    },
    retryable: false,
    channelBroken: false,
    providerText: 'email.sending.error.email.recipient_suppressed',
    docToken: '`400 email.recipient_suppressed`',
  },
  {
    name: 'email.too_big',
    reply: {
      status: 400,
      code: 0,
      message: 'email.sending.error.email.too_big',
    },
    retryable: false,
    channelBroken: false,
    providerText: 'email.sending.error.email.too_big',
    docToken: 'Any other `4xx`',
  },
  {
    name: 'a 502 that is not from Email Service',
    reply: { status: 502, code: 0, message: 'Bad gateway' },
    retryable: false,
    channelBroken: false,
    providerText: 'Cloudflare answered 502: Bad gateway',
    docToken: 'Any other `5xx`',
  },
  {
    name: 'a timeout',
    reply: 'hang',
    retryable: false,
    channelBroken: false,
    providerText: 'Cloudflare did not answer within 9 seconds',
    docToken: 'timeout',
  },
]
