import { vi } from 'vitest'

/**
 * A webhook receiver the test controls. It replaces the Worker's global `fetch`
 * (the Worker runs in this same isolate), so every request the webhook kind
 * sends lands here. Each request is kept, and the test chooses the answer.
 * Call `vi.unstubAllGlobals()` after each test.
 */

export const receiverUrl = 'https://hooks.example.com/catalyst'

export type Received = {
  url: string
  method: string
  headers: Headers
  body: string
  redirect: RequestInit['redirect']
}

/**
 * What the receiver does with the next request:
 * a status code, `hang` (never answers; the request ends when the sender's
 * signal aborts, as a real `fetch` does), or `network` (the connection fails).
 */
export type Reply = number | 'hang' | 'network'

export type Receiver = {
  received: Received[]
  /** Sets the answer for every later request. */
  reply(next: Reply): void
}

export function startReceiver(first: Reply = 200): Receiver {
  let answer: Reply = first
  const received: Received[] = []
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init)
      received.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: await request.text(),
        redirect: init?.redirect,
      })
      if (answer === 'network') {
        throw new TypeError('Network connection lost.')
      }
      if (answer === 'hang') {
        const signal = init?.signal
        return new Promise<Response>((_, reject) => {
          if (!signal) return
          if (signal.aborted) reject(signal.reason)
          signal.addEventListener('abort', () => reject(signal.reason))
        })
      }
      const status = answer
      const nullBody = status === 204 || (status >= 300 && status < 400)
      return new Response(nullBody ? null : `answer ${status}`, {
        status,
        headers:
          status >= 300 && status < 400
            ? { location: 'https://elsewhere.example.com/' }
            : {},
      })
    },
  )
  return {
    received,
    reply(next) {
      answer = next
    },
  }
}
