import { env } from 'cloudflare:test'
import { expect } from 'vitest'
import { call } from './api'
import { identify } from './ingest'
import {
  connectOk,
  type Provider,
  type ProviderRequest,
  resendConfig,
  startProvider,
} from './provider'
import { newSendIngest, type SendIngest } from './rules'

/**
 * Helpers for the unsubscribe and suppression tests (KWIK-1732). The links
 * come out of the emails a fake Resend received, as a person gets them.
 */

export type EmailSetup = SendIngest & { provider: Provider; channelId: string }

/** An account, a product and a connected Email channel on a fake Resend that accepts every email. */
export async function newEmailSetup(): Promise<EmailSetup> {
  const provider = startProvider()
  provider.on('/domains', { status: 200, body: { object: 'list', data: [] } })
  provider.on('/emails', { status: 200, body: { id: 'resend_1' } })
  const ingest = await newSendIngest()
  const channel = await connectOk(
    ingest.session,
    ingest.productId,
    'email_resend',
    resendConfig,
  )
  provider.requests.length = 0
  return { ...ingest, provider, channelId: channel.id }
}

/** The emails that reached Resend: every `POST /emails`. */
export function emailsSent(provider: Provider): ProviderRequest[] {
  return provider.requests.filter(
    (r) => r.method === 'POST' && r.url.endsWith('/emails'),
  )
}

/** The link in one email's `List-Unsubscribe` header, without the brackets. */
export function linkOf(request: ProviderRequest | undefined): string {
  const headers = request?.json?.headers as Record<string, string> | undefined
  const match = /^<(https:\/\/[^<>\s]+)>$/.exec(
    headers?.['List-Unsubscribe'] ?? '',
  )
  if (!match?.[1]) throw new Error(`no link in ${request?.body}`)
  return match[1]
}

/** `/u/<token>` of a link. */
export function pathOf(link: string): string {
  return new URL(link).pathname
}

/** Who a link says it is for: the token's payload, read without product code. */
export function payloadOf(link: string): unknown {
  const payload = pathOf(link).replace('/u/', '').split('.')[0] ?? ''
  const binary = atob(payload.replaceAll('-', '+').replaceAll('_', '/'))
  return JSON.parse(
    new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))),
  )
}

export type SuppressionRow = {
  product_id: string
  medium: string
  user_id: string
  source: string
  created_at: number
  reach: string | null
}

/** The product's rows in D1 `suppressions`, read directly. */
export async function suppressionRows(
  productId: string,
): Promise<SuppressionRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM suppressions WHERE product_id = ? ORDER BY medium, user_id',
  )
    .bind(productId)
    .all<SuppressionRow>()
  return results
}

/** `/v1/unsubscribe` or `/v1/resubscribe`. Pass `key: null` to send no key. */
export function v1(
  ingest: Pick<SendIngest, 'key' | 'env'>,
  action: 'unsubscribe' | 'resubscribe',
  body: unknown,
  key: string | null = ingest.key,
): Promise<Response> {
  return call('POST', `/v1/${action}`, {
    env: ingest.env,
    headers: key === null ? {} : { authorization: `Bearer ${key}` },
    body,
  })
}

/** Writes the user's traits, so later events need carry none. */
export async function identifyOk(
  ingest: Pick<SendIngest, 'key' | 'env'>,
  userId: string,
  traits: Record<string, unknown>,
): Promise<void> {
  const response = await identify(ingest, { user_id: userId, traits })
  expect(response.status).toBe(200)
}

/** A request with a form body and no session: a browser's button, or a mail app's one-click call. */
export function postForm(path: string, form = ''): Promise<Response> {
  return call('POST', path, { form })
}
