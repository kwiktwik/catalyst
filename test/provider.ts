import { vi } from 'vitest'
import { call } from './api'
import { channelsPath } from './channels'

/**
 * A fake Meta Graph API, Resend API and Cloudflare API (KWIK-1730). It replaces the
 * Worker's global `fetch` (the Worker runs in this isolate), keeps every
 * request, and answers each one with what the test chose. No request leaves
 * the test. Call `vi.unstubAllGlobals()` after each test.
 */

export type ProviderRequest = {
  url: string
  method: string
  headers: Headers
  body: string
  json: Record<string, unknown> | null
}

/**
 * What the provider does with a request: a status and a JSON body, `hang`
 * (never answers; the request ends when the sender's signal aborts, as a real
 * `fetch` does) or `network` (the connection fails).
 */
export type ProviderReply =
  { status: number; body?: unknown } | 'hang' | 'network'

export type Provider = {
  requests: ProviderRequest[]
  /** Sets the answer for every later request whose URL contains `match` (the latest call wins). */
  on(match: string, reply: ProviderReply): void
}

export function startProvider(): Provider {
  const requests: ProviderRequest[] = []
  const routes: Array<{ match: string; reply: ProviderReply }> = []
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init)
      const body = await request.text()
      let json: Record<string, unknown> | null = null
      try {
        json = JSON.parse(body) as Record<string, unknown>
      } catch {
        json = null
      }
      requests.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body,
        json,
      })
      const route = [...routes]
        .reverse()
        .find((r) => request.url.includes(r.match))
      const reply: ProviderReply = route?.reply ?? {
        status: 404,
        body: { error: { message: `no fake for ${request.url}` } },
      }
      if (reply === 'network') throw new TypeError('Network connection lost.')
      if (reply === 'hang') {
        const signal = init?.signal
        return new Promise<Response>((_, reject) => {
          if (!signal) return
          if (signal.aborted) reject(signal.reason)
          signal.addEventListener('abort', () => reject(signal.reason))
        })
      }
      return new Response(
        reply.body === undefined ? null : JSON.stringify(reply.body),
        {
          status: reply.status,
          headers: { 'content-type': 'application/json' },
        },
      )
    },
  )
  return {
    requests,
    on(match, reply) {
      routes.push({ match, reply })
    },
  }
}

export const graphHost = 'https://graph.facebook.com/'
export const resendHost = 'https://api.resend.com/'

/** A phone number id and token in the shape Meta gives them; never real. */
export const whatsappConfig = {
  phone_number_id: '106540352242922',
  access_token: 'EAAGtest0000000000000000000000000000token',
}

/** A Resend key in the shape Resend gives it; never real. */
export const resendConfig = {
  api_key: 're_test_0000000000000000000000000000',
  from: 'Catalyst Test <hello@mail.example.com>',
}

/** An account ID and a token in the shape Cloudflare gives them; never real. */
export const cloudflareConfig = {
  account_id: '0123456789abcdef0123456789abcdef',
  api_token: 'cfat_test_000000000000000000000000000000',
  from: 'Catalyst Test <hello@mail.example.com>',
}

/** What Cloudflare answers `GET /accounts/<id>/email/sending/limits` with a working token. */
export const cloudflareLimits = {
  status: 200,
  body: {
    success: true,
    errors: [],
    messages: [],
    result: { quota: { unit: 'day', value: 1000 } },
  },
} as const

/** What Meta answers `GET /<phone_number_id>` with a working token. */
export const metaPhoneNumber = {
  status: 200,
  body: {
    verified_name: 'Test Number',
    display_phone_number: '15550783881',
    id: whatsappConfig.phone_number_id,
    quality_rating: 'GREEN',
  },
} as const

/** Meta's error envelope (developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes). */
export function metaError(
  status: number,
  code: number | null,
  message: string,
  details?: string,
): ProviderReply {
  return {
    status,
    body: {
      error: {
        message,
        type: 'OAuthException',
        ...(code === null ? {} : { code }),
        ...(details
          ? { error_data: { messaging_product: 'whatsapp', details } }
          : {}),
        fbtrace_id: 'AbCdEfGhIjKlMnOp',
      },
    },
  }
}

/** Resend's error body (resend.com/docs/api-reference/errors). */
export function resendError(
  status: number,
  name: string,
  message: string,
): ProviderReply {
  return { status, body: { statusCode: status, name, message } }
}

/** Cloudflare's error envelope (developers.cloudflare.com/api). */
export function cloudflareError(
  status: number,
  code: number,
  message: string,
): ProviderReply {
  return {
    status,
    body: {
      success: false,
      errors: [{ code, message }],
      messages: [],
      result: null,
    },
  }
}

/** Cloudflare's answer to a send: the address is in one of its four lists. */
export function cloudflareSent(
  id: string,
  list:
    | 'delivered'
    | 'queued'
    | 'permanent_bounces'
    | 'suppressed_recipients' = 'queued',
): ProviderReply {
  return {
    status: 200,
    body: {
      success: true,
      errors: [],
      messages: [],
      result: {
        message_id: `<${id}@mail.example.com>`,
        delivered: [],
        permanent_bounces: [],
        queued: [],
        suppressed_recipients: [],
        [list]: ['ada@example.com'],
      },
    },
  }
}

/** Meta's answer to a template send. */
export function metaSent(wamid: string): ProviderReply {
  return {
    status: 200,
    body: {
      messaging_product: 'whatsapp',
      contacts: [{ input: '919800000000', wa_id: '919800000000' }],
      messages: [{ id: wamid, message_status: 'accepted' }],
    },
  }
}

export type ChannelResult =
  | { ok: true; providerMessageId: string | null }
  | {
      ok: false
      retryable: boolean
      reason: string
      detail?: string
      channelBroken?: boolean
    }

/** Connects a channel through `POST /api/products/:id/channels`. */
export function connect(
  session: string,
  productId: string,
  kind: 'whatsapp_cloud' | 'email_resend' | 'email_cloudflare',
  config: Record<string, unknown>,
  name = kind === 'whatsapp_cloud' ? 'WhatsApp' : 'Email',
): Promise<Response> {
  return call('POST', channelsPath(productId), {
    session,
    body: { kind, name, config },
  })
}

export async function connectOk(
  session: string,
  productId: string,
  kind: 'whatsapp_cloud' | 'email_resend' | 'email_cloudflare',
  config: Record<string, unknown>,
): Promise<{ id: string; status: string }> {
  const response = await connect(session, productId, kind, config)
  if (response.status !== 201) {
    throw new Error(
      `connect answered ${response.status}: ${await response.text()}`,
    )
  }
  return (
    (await response.json()) as { channel: { id: string; status: string } }
  ).channel
}

/** Send test (`POST …/channels/:id/test`) to `to` with `message`. */
export async function sendTest(
  session: string,
  productId: string,
  channelId: string,
  to: string,
  message: Record<string, unknown>,
): Promise<{
  result: ChannelResult
  channel: { status: string; status_reason: string | null }
}> {
  const response = await call(
    'POST',
    `${channelsPath(productId, channelId)}/test`,
    { session, body: { to, message } },
  )
  if (response.status !== 200) {
    throw new Error(
      `send test answered ${response.status}: ${await response.text()}`,
    )
  }
  return (await response.json()) as {
    result: ChannelResult
    channel: { status: string; status_reason: string | null }
  }
}
