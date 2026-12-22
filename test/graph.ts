import { vi } from 'vitest'
import { call } from './api'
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

/** A fake Graph API holding one WhatsApp account's templates. Nothing reaches Meta. Call `vi.unstubAllGlobals()` after each test. */

export const config = {
  phone_number_id: phoneNumberId,
  access_token: 'EAAGtest_token',
  business_account_id: accountId,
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
  }
  const json = (body: unknown, status = 200) => Response.json(body, { status })
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      graph.urls.push(request.url)
      if (url.pathname.endsWith('/messages')) {
        const body = (await request.json()) as Record<string, unknown>
        graph.sends.push(body)
        return json({
          contacts: [{ input: body.to, wa_id: body.to }],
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
