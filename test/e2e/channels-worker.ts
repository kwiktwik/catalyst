import { registerChannel } from '../../src/worker/channels'
import { fakeChannel } from '../fixtures/fake-channel'

/**
 * The Worker as `src/worker/index.ts` builds it, for `channels.spec.ts`, with
 * three test-only additions:
 *
 * - the fake kind of `test/fixtures/fake-channel.ts`, added by one
 *   `registerChannel` call (T8);
 * - a host the spec's local receiver answers on. The webhook kind refuses
 *   `http://`, IP literals and `localhost`, so the spec connects
 *   `https://r-<port>.catalyst.test/...`, and this sends it to
 *   `http://127.0.0.1:<port>/...`;
 * - calls to Resend go to that receiver too, on the port in the API key
 *   (`re_e2e_<port>`). Any other key fails, so no spec can reach Resend.
 *
 * Every other request is untouched.
 */
registerChannel(fakeChannel)

const receiverHost = /^r-(\d+)\.catalyst\.test$/
const realFetch = globalThis.fetch

globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === 'api.resend.com') {
    const key = new Request(input, init).headers.get('authorization') ?? ''
    const port = /^Bearer re_e2e_(\d+)$/.exec(key)?.[1]
    if (!port) return Promise.reject(new TypeError('No local Resend.'))
    return realFetch(`http://127.0.0.1:${port}${url.pathname}`, init)
  }
  const match = receiverHost.exec(url.hostname)
  if (!match) return realFetch(input, init)
  const local = `http://127.0.0.1:${match[1]}${url.pathname}${url.search}`
  return input instanceof Request
    ? realFetch(new Request(local, input), init)
    : realFetch(local, init)
}

export { default } from '../../src/worker/index'
