import { registerChannel } from '../../src/worker/channels'
import type { Bindings } from '../../src/worker/env'
import worker from '../../src/worker/index'
import { fakeChannel } from '../fixtures/fake-channel'
import {
  carousel,
  orderShipped,
  paused,
  phoneNumberId,
  saleNamed,
} from '../fixtures/whatsapp-templates'

/**
 * The Worker as `src/worker/index.ts` builds it, for `channels.spec.ts`, with
 * six test-only additions:
 *
 * - the fake kind of `test/fixtures/fake-channel.ts`, added by one
 *   `registerChannel` call (T8);
 * - a host the spec's local receiver answers on. The webhook kind refuses
 *   `http://`, IP literals and `localhost`, so the spec connects
 *   `https://r-<port>.catalyst.test/...`, and this sends it to
 *   `http://127.0.0.1:<port>/...`;
 * - calls to Resend go to that receiver too, on the port in the API key
 *   (`re_e2e_<port>`). Any other key fails, so no spec can reach Resend;
 * - a fake Cloudflare API that accepts every token and every email, so nothing
 *   reaches Cloudflare;
 * - a fake Graph API with one account's templates, so nothing reaches Meta;
 * - `POST /api/test-d1` runs the SQL in its body. A write to the file from
 *   outside (`d1` in `local-d1.ts`) locks it, and a request of another test
 *   that writes at that moment fails with `SQLITE_BUSY`.
 *
 * Every other request is untouched.
 */
registerChannel(fakeChannel)

const receiverHost = /^r-(\d+)\.catalyst\.test$/
const realFetch = globalThis.fetch

function graphAnswer(path: string, token: string): Response {
  if (path.endsWith('/message_templates')) {
    // The specs choose what goes wrong with the token they connect.
    if (token.endsWith('expired')) {
      const error = { code: 190, message: 'Session has expired' }
      return Response.json({ error }, { status: 401 })
    }
    if (token.endsWith('empty')) return Response.json({ data: [] })
    return Response.json({ data: [orderShipped, saleNamed, paused, carousel] })
  }
  if (path.endsWith('/messages')) {
    return Response.json({ messages: [{ id: `wamid.${crypto.randomUUID()}` }] })
  }
  return Response.json({ data: [{ id: phoneNumberId }] })
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === 'api.resend.com') {
    const key = new Request(input, init).headers.get('authorization') ?? ''
    const port = /^Bearer re_e2e_(\d+)$/.exec(key)?.[1]
    if (!port) return Promise.reject(new TypeError('No local Resend.'))
    return realFetch(`http://127.0.0.1:${port}${url.pathname}`, init)
  }
  if (url.hostname === 'api.cloudflare.com') {
    const message_id = `<${crypto.randomUUID()}@mail.example.com>`
    return Response.json({ success: true, errors: [], result: { message_id } })
  }
  if (url.hostname === 'graph.facebook.com') {
    const headers = new Headers(
      input instanceof Request ? input.headers : init?.headers,
    )
    return graphAnswer(url.pathname, headers.get('authorization') ?? '')
  }
  const match = receiverHost.exec(url.hostname)
  if (!match) return realFetch(input, init)
  const local = `http://127.0.0.1:${match[1]}${url.pathname}${url.search}`
  return input instanceof Request
    ? realFetch(new Request(local, input), init)
    : realFetch(local, init)
}

export default {
  ...worker,
  fetch: async (request, env, ctx) => {
    if (new URL(request.url).pathname !== '/api/test-d1') {
      return worker.fetch(request, env, ctx)
    }
    await env.DB.prepare(await request.text()).run()
    return new Response('ok')
  },
} satisfies ExportedHandler<Bindings>
