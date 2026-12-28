import type { Context } from 'hono'
import { type AppEnv, apiError } from './http'

/**
 * `/assets/*`: the built scripts and styles. `public/_headers` lets a browser
 * keep them for a year, and Cloudflare puts that header on every answer under
 * `/assets/`, also on the web page it serves with `200` for a file that is not
 * there (an old tab after a deploy, or a deploy still rolling out). Kept under a
 * script's address, that page would break the app for a year. So only a real
 * file leaves here with that header.
 */
export async function builtFile(c: Context<AppEnv>): Promise<Response> {
  const file = await c.env.ASSETS.fetch(c.req.raw)
  // No built file is HTML. A `304` for the web page carries this type too.
  if (file.headers.get('Content-Type')?.startsWith('text/html')) {
    c.header('Cache-Control', 'no-store')
    return apiError(c, 404, 'not_found', 'There is no file at this address.')
  }
  if (file.ok || file.status === 304) return file
  const failed = new Response(file.body, file)
  failed.headers.set('Cache-Control', 'no-store')
  return failed
}
