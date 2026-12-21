import { registerChannel } from '../../src/worker/channels'
import { fakeChannel } from '../fixtures/fake-channel'

/**
 * The Worker as `src/worker/index.ts` builds it, for `channels.spec.ts`, with
 * two test-only additions:
 *
 * - the fake kind of `test/fixtures/fake-channel.ts`, added by one
 *   `registerChannel` call (T8);
 * - a host the spec's local receiver answers on. The webhook kind refuses
 *   `http://`, IP literals and `localhost`, so the spec connects
 *   `https://r-<port>.catalyst.test/...`, and this sends it to
 *   `http://127.0.0.1:<port>/...`. Every other request is untouched.
 */
registerChannel(fakeChannel)

const receiverHost = /^r-(\d+)\.catalyst\.test$/
const realFetch = globalThis.fetch

globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  const match = receiverHost.exec(url.hostname)
  if (!match) return realFetch(input, init)
  const local = `http://127.0.0.1:${match[1]}${url.pathname}${url.search}`
  return input instanceof Request
    ? realFetch(new Request(local, input), init)
    : realFetch(local, init)
}

export { default } from '../../src/worker/index'
