import { vi } from 'vitest'
import { hmacSha256Hex } from '../src/worker/crypto'
import { call, origin } from './api'
import { channelsPath } from './channels'
import {
  accountId,
  carousel,
  orderShipped,
  paused,
  phoneNumberId,
  saleNamed,
} from './fixtures/whatsapp-templates'
import { newSendIngest, type SendIngest } from './rules'
import worker from './worker-entry'

/** A fake Graph API holding one WhatsApp account's templates. Nothing reaches Meta. Call `vi.unstubAllGlobals()` after each test. */

export const appSecret = 'app_secret_0123456789'

export const config = {
  phone_number_id: phoneNumberId,
  access_token: 'EAAGtest_token',
  business_account_id: accountId,
  app_secret: appSecret,
}

export type Graph = {
  /** The JSON bodies of the message sends, in order. */
  sends: Record<string, unknown>[]
  urls: string[]
  templates: unknown[]
  /** The ids of the account's phone numbers. */
  numbers: string[]
  /** Set to answer the template list with this error. */
  listError: { status: number; code: number; message: string } | null
  /** The `wa_id` a send answers with. Default: the number sent to. */
  waId: string | null
  /** Refuses the sends to a path that ends with it, `/messages` for one. */
  sendErrors: Record<string, { status: number; code: number; message: string }>
}

export function startGraph(
  templates: unknown[] = [orderShipped, saleNamed, paused, carousel],
): Graph {
  const graph: Graph = {
    sends: [],
    urls: [],
    templates,
    numbers: [phoneNumberId],
    listError: null,
    waId: null,
    sendErrors: {},
  }
  const json = (body: unknown, status = 200) => Response.json(body, { status })
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      graph.urls.push(request.url)
      if (/\/(marketing_)?messages$/.test(url.pathname)) {
        const body = (await request.json()) as Record<string, unknown>
        graph.sends.push(body)
        const refused = Object.entries(graph.sendErrors).find(([path]) =>
          url.pathname.endsWith(path),
        )
        if (refused) {
          const { status, code, message } = refused[1]
          return json({ error: { code, message } }, status)
        }
        return json({
          contacts: [{ input: body.to, wa_id: graph.waId ?? body.to }],
          messages: [{ id: `wamid.${graph.sends.length}` }],
        })
      }
      if (url.pathname.endsWith(`/${accountId}/phone_numbers`)) {
        const size = Number(url.searchParams.get('limit'))
        const from = Number(url.searchParams.get('after') ?? 0)
        return json({
          data: graph.numbers.slice(from, from + size).map((id) => ({ id })),
          paging: { cursors: { after: String(from + size) } },
        })
      }
      if (url.pathname.endsWith('/message_templates')) {
        if (graph.listError) {
          const { status, code, message } = graph.listError
          return json({ error: { code, message } }, status)
        }
        const size = Number(url.searchParams.get('limit'))
        const from = Number(url.searchParams.get('after') ?? 0)
        const name = url.searchParams.get('name')
        const all = graph.templates.filter(
          (item) => !name || (item as { name: string }).name.includes(name),
        )
        return json({
          data: all.slice(from, from + size),
          paging: { cursors: { after: String(from + size) } },
        })
      }
      if (url.pathname.endsWith(`/${phoneNumberId}`)) {
        return json({ id: phoneNumberId })
      }
      return json({ error: { code: 100, message: 'Unknown object' } }, 400)
    },
  )
  return graph
}

export type WhatsApp = SendIngest & { channelId: string; graph: Graph }

export function connect(
  ingest: SendIngest,
  values: Record<string, unknown> = config,
): Promise<Response> {
  return call('POST', channelsPath(ingest.productId), {
    session: ingest.session,
    body: { kind: 'whatsapp_cloud', name: 'WhatsApp', config: values },
  })
}

export async function newWhatsApp(
  values: Record<string, unknown> = config,
): Promise<WhatsApp> {
  const graph = startGraph()
  const ingest = await newSendIngest()
  const response = await connect(ingest, values)
  if (response.status !== 201) {
    throw new Error(`connect: ${await response.text()}`)
  }
  const { channel } = (await response.json()) as { channel: { id: string } }
  graph.urls.length = 0
  return { ...ingest, channelId: channel.id, graph }
}

/** A request as Meta makes it: no session and no `Origin`. */
export async function callback(
  setup: WhatsApp,
  payload: unknown,
  secret = appSecret,
): Promise<Response> {
  const body = JSON.stringify(payload)
  return worker.fetch(
    new Request(`${origin}/v1/callbacks/${setup.channelId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${await hmacSha256Hex(secret, body)}`,
      },
      body,
    }),
    setup.env,
  )
}

export function change(
  value: Record<string, unknown>,
  numberId = phoneNumberId,
  field = 'messages',
) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: accountId,
        changes: [
          {
            field,
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: numberId },
              ...value,
            },
          },
        ],
      },
    ],
  }
}

export const seconds = (ms: number) => String(Math.floor(ms / 1000))
