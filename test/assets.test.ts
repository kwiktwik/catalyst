import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { app } from '../src/worker/app'

const year = 'public, max-age=31536000, immutable'

/** Cloudflare's asset server puts the header of `public/_headers` on every answer. */
function ask(status: number, type: string) {
  const headers = { 'Content-Type': type, 'Cache-Control': year }
  const body = status === 304 ? null : 'body'
  const ASSETS = {
    fetch: async () => new Response(body, { status, headers }),
  } as unknown as Fetcher
  return app.request('/assets/index-abc.js', {}, { ...env, ASSETS })
}

it.each([
  {
    what: 'a file',
    status: 200,
    type: 'text/javascript',
    answer: 200,
    cache: year,
  },
  {
    what: 'a file the browser has',
    status: 304,
    type: 'text/javascript',
    answer: 304,
    cache: year,
  },
  {
    what: 'the page for a missing file',
    status: 200,
    type: 'text/html',
    answer: 404,
    cache: 'no-store',
  },
  {
    what: 'the page for a missing file, held from before',
    status: 304,
    type: 'text/html; charset=utf-8',
    answer: 404,
    cache: 'no-store',
  },
  {
    what: 'a failure',
    status: 500,
    type: 'text/plain',
    answer: 500,
    cache: 'no-store',
  },
])(
  'only a real file is kept for a year: $what',
  async ({ status, type, answer, cache }) => {
    const response = await ask(status, type)
    expect(response.status).toBe(answer)
    expect(response.headers.get('cache-control')).toBe(cache)
  },
)
